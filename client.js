/**
 * dsh-session-mapper · Client half (browser ModuleLoader entry).
 * =============================================================================
 * DSH loads this single file as `dsh-session-mapper`; it uses React from the
 * host module table and talks to the Host half over the `/session-map` RPC
 * channel. There is intentionally no bundler and no JSX.
 *
 * Sections:
 *   0. constants                 1. i18n dictionaries
 *   2. pure utilities           3. mention codec / knowledge helpers
 *   4. graph model (pure)       5. layout and overview LOD
 *   6. RPC wrapper              7. preferences, host map data, unread, dialogs
 *   8. styles                   9. shared overlays
 *  10. map page                11. sidebar tree and mode toggle
 *  12. actions                 13. apply(ctx), slot wiring and test hooks
 *
 * Persistent identifiers such as `dsh-session-map.*` localStorage keys, the
 * `/session-map` RPC channel, and `session-map-knowledge/` are kept from the
 * plugin's earlier name so existing user data survives the package rename.
 * `window.__dsm_model` exposes pure model helpers; `window.__dsm_test` is the
 * browser acceptance surface. See docs/architecture.md and docs/reference.md.
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-mapper',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useMemo, useCallback, useSyncExternalStore } = React

    // ---------------------------------------------------------------- 0. constants
    const NS = 'dsh-session-mapper'
    const PANEL_ID = 'session-map'
    const CHANNEL = '/session-map'
    // Historical prefixes: keep these values stable across the rename so
    // existing preferences, caches, and read state continue to work.
    const LS_KEY = 'dsh-session-map.ui'
    const LS_CACHE_PREFIX = 'dsh-session-map.cache.'
    const ROOT_KEY = 'root'
    const CARD_W = 220
    const CARD_H = 92
    const GAP_X = 300
    const GAP_Y = 126
    const MIN_ZOOM = 0.01
    const MAX_ZOOM = 2.6
    const OVERVIEW_ZOOM = 0.55
    const MAX_CARDS = 250
    /** Auto-focus anchor: the CURRENT SESSION is centred in its own workspace; the
     *  WORKSPACE ROOT of a foreign workspace sits at 50%-30% of the canvas width. */
    const VIEW_ROOT_SHIFT = 0.3
    /** Max rows rendered per sidebar-tree layer before "还有 N 个" (siblings / children). */
    const SIDEBAR_LAYER_LIMIT = 20
    const HOST_TIMEOUT_MS = 20000
    // Long sessions are summarized in several sequential calls (chunk extraction
    // + final merge), and each call may think before answering; keep the client
    // ceiling well above the Host's own per-call retries.
    const GENERATE_TIMEOUT_MS = 600000
    const DELTA_INTERVAL_MS = 3000
    const SAVE_DEBOUNCE_MS = 300
    // Unread tracking (docs/usage.md#status-waiting-and-unread): a read is written 150ms after the
    // last trigger (current-session switch / turn end / map open), retried silently once.
    const READ_DEBOUNCE_MS = 150
    const READ_RETRY_MS = 900
    // Background unread sync while the map panel is closed (so the sidebar badge and
    // the tree dots update after a background turn finishes). The map panel polls
    // `map.delta` itself every DELTA_INTERVAL_MS, so this is only a slow backstop.
    const UNREAD_SYNC_INTERVAL_MS = 5000
    const SESSION_URI_PREFIX = 'dsh-session:'
    // Child-title defaults (docs/usage.md#fork-titles-and-lineage): the Host owns the template and
    // byte budget (`maxTitleBytes=80`, generate ≤78 to leave normalize headroom). The
    // client keeps an identical local fallback so a fork never blocks when the Host RPC
    // is unavailable (older Host, plugin still booting, transport error).
    const CHILD_TITLE_BYTE_LIMIT = 78
    const DEFAULT_CHILD_TITLE_TEMPLATE = '{parent}的子会话 {time}'
    // ---- knowledge UX v2 (docs/usage.md#knowledge): client-only placeholder
    // state, per-workspace knowledge read status and the native document integration.
    const PENDING_KNOWLEDGE_PREFIX = 'pending-knowledge:'
    const LS_KNOWLEDGE_UNREAD_PREFIX = 'dsh-session-map.knowledgeUnread.'
    const DEFAULT_KNOWLEDGE_DIR = 'session-map-knowledge'
    const NATIVE_RESOURCE_SESSION_PREFIX = 'dsh-resource://file/session/'
    // `@` mention menu 「知识」 category (docs/usage.md#mention-knowledge-in-chat): the Host
    // `knowledge.list` payload is cached per workspace for 5 s (in-flight requests are
    // deduped, failures cache an empty list) and the rendered candidate list is capped
    // at 200 rows as a defence against very large knowledge directories.
    const KNOWLEDGE_MENTION_LIMIT = 200
    const KNOWLEDGE_LIST_CACHE_MS = 5000
    // Canvas 「增加已有知识」 picker (docs/usage.md#bring-in-existing-markdown): the
    // dialog is an explorer over the WHOLE machine (`fs.browse`), so the last visited
    // directory is remembered to reopen where the user left off.
    const LS_KNOWLEDGE_BROWSE_DIR = 'dsh-session-map.knowledgeBrowse.lastDir'
    // Default "notes" text of the generate dialog: NOT a locked prompt — it is only the
    // textarea's initial value; the user may edit or clear it (empty → no `instructions`).
    const DEFAULT_GENERATE_INSTRUCTIONS_ZH =
      '精简的总结会话，生成未来可被复用的知识条目，确保未来引用知识条目就能获得所有上下文要点'
    const DEFAULT_GENERATE_INSTRUCTIONS_EN =
      'Condense this session into a reusable knowledge entry, so that referencing the entry later brings every essential piece of context.'

    // ---------------------------------------------------------------- 1. i18n

    /**
     * Session status → native `StateDot` label table. Single source of truth:
     * the i18n dictionaries spread `zh`/`en` below, and the pure `sessionStatusVisual()`
     * helper returns the same strings for unit tests. Wording is copied 1:1 from DSH's
     * native session list: `pendingInteraction` kinds are 等待审批 / 计划待审 / 等待回答,
     * then 进行中 (running), 已完成 (completed & unread — our "待读"), 空闲 (idle).
     */
    const SESSION_STATUS_VISUALS = {
      statusWaitingApproval: { state: 'warning', zh: '等待审批', en: 'Waiting for approval' },
      statusPlanReview: { state: 'warning', zh: '计划待审', en: 'Plan awaiting review' },
      statusWaitingAnswer: { state: 'warning', zh: '等待回答', en: 'Waiting for answer' },
      statusOngoing: { state: 'ongoing', zh: '进行中', en: 'Running' },
      statusDone: { state: 'done', zh: '已完成', en: 'Completed' },
      statusIdle: { state: 'idle', zh: '空闲', en: 'Idle' },
    }
    /** `pendingInteraction.kind` → native warning label (all three are warnings). */
    const SESSION_STATUS_WARNING_LABELS = {
      approval: 'statusWaitingApproval',
      'plan-review': 'statusPlanReview',
      question: 'statusWaitingAnswer',
    }
    const SESSION_STATUS_LABEL_I18N = {
      zh: Object.fromEntries(Object.entries(SESSION_STATUS_VISUALS).map(([key, visual]) => [key, visual.zh])),
      en: Object.fromEntries(Object.entries(SESSION_STATUS_VISUALS).map(([key, visual]) => [key, visual.en])),
    }

    const DICT = {
      zh: {
        ...SESSION_STATUS_LABEL_I18N.zh,
        panel: '会话地图',
        /** Shortcut command label shown in DSH's shortcut reference/settings. */
        shortcutToggle: '打开 / 关闭会话地图',
        treeTitle: '会话地图',
        openMapBtn: '⛶ 全屏地图',
        footerToggleToTree: '显示会话树',
        footerToggleToNative: '原生清单',
        footerToggleHintTree: '当前为原生清单。点击显示会话树。',
        footerToggleHintNative: '当前为会话树。点击切回原生清单。',
        toastSidebarNative: '已切回原生清单',
        toastRestoreTree: '恢复会话树',
        toastSidebarTree: '已恢复会话树',
        sidebarModeBtn: '左栏模式',
        sidebarModeAt: '左栏模式：{mode} · 点击切换',
        modeTree: '会话树',
        modeNative: '原生清单',
        hintTitle: '树模式已替换左侧会话清单',
        hint: '原生搜索/分组/置顶/拖拽与会话行菜单暂不可用。用左下角「原生清单 / 显示会话树」开关随时切回。右键会话可用：打开 / 派生 / 总结知识 / 重命名 / 归档 / 复制 ID / 作为上下文。',
        hintOk: '知道了',
        root: '工作区根',
        current: '当前',
        badgeRunning: '运行中',
        badgeWaiting: '待回答',
        badgeUnread: '待阅读',
        badgeRunningAt: '会话正在运行',
        badgeWaitingAt: '会话正在等待你回答',
        badgeUnreadAt: '会话已完成，你还没读',
        children: '子会话',
        childBadge: '{n} 子',
        moreChildren: '还有 {n} 个',
        lessChildren: '收起',
        moreSiblings: '还有 {n} 个同层会话',
        lessSiblings: '收起同层会话',
        noChildren: '暂无子会话',
        empty: '当前工作区还没有会话。',
        onlyRelations: '仅显示会话关系 · 知识见地图',
        treeEmptyHint: '点击「全屏地图」查看概览。',
        mapTitle: '会话地图',
        workspaceSwitcher: '切换工作区',
        workspaceCurrent: '当前会话',
        workspaceFollow: '回到当前工作区',
        workspaceSwitchToast: '已切换到工作区「{title}」',
        search: '搜索会话与知识…',
        filterAll: '全部',
        filterSession: '会话',
        filterRunning: '运行中',
        filterArchived: '归档',
        filterKnowledge: '知识',
        filterUnread: '未读',
        markAllRead: '全部已读',
        markUnread: '标为未读',
        markRead: '标为已读',
        unreadSummary: '{n} 条未读',
        unreadBadgeTitle: '{n} 条未读会话',
        toastMarkedAllRead: '已全部标为已读',
        zoomIn: '放大',
        zoomOut: '缩小',
        fit: '适应',
        autoLayout: '自动布局',
        refresh: '刷新',
        settings: '设置',
        back: '返回会话',
        loading: '加载中…',
        hostError: 'Host 通道不可用：',
        retry: '重试',
        nodesEdges: '{n} 节点 / {e} 边',
        knowledgeCount: '{n} 条知识',
        indexing: '引用关系建立中 {done}/{total}',
        indexed: '引用已索引',
        legendFork: '派生',
        legendKnowledge: '知识',
        legendReference: '引用',
        legendParent: '父子/挂靠',
        rootTag: '工作区根',
        attachToast: '已挂到「{title}」下',
        reparentToast: '已改挂到「{title}」下',
        detachToast: '已从父级移出',
        attachHint: '松手挂到「{title}」下',
        detach: '从父级移出',
        emptyMap: '当前工作区还没有可显示的会话',
        emptyMapHint: '点击「返回会话」开始对话，或从会话节点派生新的子会话。',
        blankSession: '新会话',
        noMatch: '没有匹配的节点',
        fork: '派生子会话',
        summarize: '总结知识',
        rename: '重命名',
        archive: '归档',
        unarchive: '取消归档',
        copyId: '复制会话 ID',
        asContext: '作为上下文',
        open: '打开会话',
        openKnowledge: '打开知识',
        deleteKnowledge: '删除知识',
        collapse: '折叠',
        expand: '展开',
        untitled: '（未命名）',
        archivedTag: '归档',
        knowledgeTag: '知识',
        sessionTag: '会话',
        toastCopiedMention: '已复制引用；粘贴到会话输入框并发送后，地图会出现引用线',
        toastCopiedId: '已复制会话 ID',
        toastCopiedPath: '已复制 @ 引用',
        toastForked: '已派生子会话',
        toastEmptyChild: '已创建空上下文子会话',
        toastSaved: '知识已保存',
        toastRenamed: '已重命名',
        toastArchived: '已归档',
        toastUnarchived: '已取消归档',
        toastAutoLayout: '已重新排布',
        toastCancelled: '已取消',
        toastRefreshed: '已刷新',
        toastDeleted: '已移到回收站',
        forkTitle: '无法派生会话',
        forkBlankTitle: '该会话还没有完成轮次',
        forkBlankBody: 'fork 无法继承上下文。你可以取消，或手工创建一个空上下文的子会话（挂在工作区根，不继承历史）。',
        forkBlankConfirm: '创建空上下文子会话',
        forkMigration: '请先打开源会话完成格式迁移后再派生。',
        forkUnavailable: '该会话暂不支持派生（可能没有已完成的轮次）。',
        forkAttachFailed: '子会话已创建，但未能挂到工作区，请检查工作区列表。',
        forkArchivedTitle: '该会话已归档',
        forkArchivedBody: '派生出的子会话是独立会话，是否继续？',
        forkFailed: '派生失败：{message}',
        forkNoSession: '找不到源会话。',
        forkRenameFailed: '子会话已创建，但默认标题设置失败。',
        generateTitle: '总结知识',
        generateFor: '来源：{title}',
        generateTopic: '文档标题（可空，留空由模型自动建议）',
        generateInstructions: '备注 / 额外要求（可空）',
        generateHint: '长会话将由 Host 分段总结；若模型未返回内容会自动降级重试。生成期间可随时取消。',
        generate: '生成',
        generating: '生成中…',
        cancel: '取消',
        previewTitle: '预览知识草稿',
        previewSource: '来源',
        previewChars: '{n} 字',
        previewTitleField: '标题',
        save: '保存',
        saving: '保存中…',
        saveFailed: '保存失败：{message}',
        saveLayoutFailed: '布局保存失败：{message}',
        generateFailed: '生成失败：{message}',
        readFailed: '读取知识失败：{message}',
        copyMention: '复制 @ 引用',
        close: '关闭',
        settingsTitle: '会话地图设置',
        settingsSidebar: '左栏模式',
        settingsTree: '树模式（替换原生清单）',
        settingsNative: '原生清单',
        settingsShowArchived: '显示归档会话（地图与左栏树灰显）',
        settingsShowSubagents: '显示 subagent 会话',
        settingsSmartNative: '切回原生清单时，按会话状态自动展开/折叠工作区',
        settingsSmartNativeHint: '只展开有「进行中 / 待阅读 / 待回答问题」会话的工作区，其余折叠。会覆盖你之前手动展开的记忆。',
        settingsSmartNativeKeepCurrent: '始终展开当前工作区（即使它没有活跃会话）',
        settingsKnowledgeDir: '知识目录',
        settingsDataDir: '数据目录',
        settingsWorkspace: '当前工作区',
        settingsFollowHost: '语言与主题跟随 DSH；缩放/过滤等本机偏好存 localStorage。',
        settingsDefault: '（默认）session-map-knowledge',
        hostManaged: '由 Host 管理（$DSH_HOME/session-map）',
        resetLayout: '重置布局',
        confirmAutoLayoutTitle: '自动布局',
        confirmAutoLayoutBody: '将清除全部手工位置并重新排布所有节点，是否继续？',
        confirm: '确定',
        ok: '好',
        archivedOpenTitle: '会话已归档',
        archivedOpenBody: '是否取消归档并打开？',
        archivedOpenConfirm: '取消归档并打开',
        renameTitle: '重命名会话',
        renamePlaceholder: '输入新的会话标题',
        renameConfirm: '保存',
        deleteKnowledgeTitle: '删除知识',
        deleteKnowledgeBody: '将移动到回收站（.trash），是否继续？',
        delete: '删除',
        notReady: '地图数据尚未就绪',
        viewportTitle: '视图',
        statusSelected: '已选中：{title}',
        cardChildCount: '{n} 子',
        refFrom: '引用',
        // ---- knowledge UX v2 (docs/usage.md#knowledge) ----------------------
        generateDefaultInstructions: DEFAULT_GENERATE_INSTRUCTIONS_ZH,
        pendingKnowledgeTitle: '生成中的知识条目',
        toastKnowledgeGenerating: '知识条目还在生成中，请稍候',
        toastKnowledgeSaved: '知识已保存，双击卡片用原生预览阅读',
        generateRetryHint: '可右键会话再次「总结知识」重试',
        knowledgeUnreadTitle: '知识条目待读',
        knowledgeUnreadBadgeTitle: '{n} 条知识待读',
        editKnowledge: '编辑',
        knowledgeEditorTitle: '编辑知识条目',
        knowledgeDraftEditorTitle: '保存生成的知识',
        generatedPleaseSave: '已生成知识草稿，请检查后保存',
        toastKnowledgeUpdated: '知识已更新',
        toastNativePreviewUnavailable: '原生文档预览不可用，已在编辑器中打开',
        toastNotKnowledgeDoc: '只支持编辑知识目录内的 Markdown 文档',
        knowledgeNotFound: '找不到该知识条目',
        adoptKnowledge: '引申为本会话的知识条目',
        toastAdopted: '已引申为会话知识条目',
        adoptFailed: '引申失败：{message}',
        // ---- canvas right-click → add existing knowledge ------------------------
        // (docs/usage.md#bring-in-existing-markdown; 中文严格用「增加已有知识」)
        addExistingKnowledge: '增加已有知识',
        pickKnowledgeTitle: '增加已有知识',
        pickKnowledgeFailed: '无法增加知识条目：{message}',
        pickKnowledgeInvalidPath: '请选择一个 Markdown 文件',
        browseHint: '浏览本机文件夹，选择一个 Markdown 文件。它会复制进本工作区的知识目录，原文件不会被移动或修改。新知识卡片会出现在你右键的位置。',
        browseUp: '上一级',
        browseShortcutWorkspace: '工作区',
        browseShortcutKnowledge: '知识目录',
        browseShortcutHome: '主目录',
        browseShortcutDesktop: '桌面',
        browseShortcutDocuments: '文档',
        browseShortcutDownloads: '下载',
        browseRefresh: '刷新',
        browseAddress: '地址（输入绝对路径后回车）',
        browseThisPc: '此电脑',
        browseEmptyFolder: '这个文件夹里没有文件夹或 Markdown 文件',
        browseOnlyMarkdown: '只显示文件夹与 .md 文件；原文件只复制，不移动也不修改。',
        browseLoading: '正在读取文件夹…',
        browseLoadFailed: '无法读取该文件夹：{message}',
        browseForbidden: '没有访问该文件夹的权限：{message}',
        browseSelected: '已选：{path}',
        browseConfirm: '确定',
        toastKnowledgeAdded: '已增加知识条目',
        toastKnowledgeAttached: '已增加知识条目，并挂到「{title}」',
        toastKnowledgeExists: '该文件已是知识条目',
        // ---- `@` mention menu 「知识」 category (docs/usage.md#mention-knowledge-in-chat) --
        // 中文严格用「知识」：它是 `@` 下拉里排在最前面的分类标题。
        knowledgeSection: '知识',
      },
      en: {
        ...SESSION_STATUS_LABEL_I18N.en,
        panel: 'Session Map',
        /** Shortcut command label shown in DSH's shortcut reference/settings. */
        shortcutToggle: 'Open / close session map',
        treeTitle: 'Session Map',
        openMapBtn: '⛶ Full map',
        footerToggleToTree: 'Show session tree',
        footerToggleToNative: 'Native list',
        footerToggleHintTree: 'Native list is active. Click to show the session tree.',
        footerToggleHintNative: 'Session tree is active. Click to switch back to the native list.',
        toastSidebarNative: 'Switched back to the native list',
        toastRestoreTree: 'Restore session tree',
        toastSidebarTree: 'Session tree restored',
        sidebarModeBtn: 'Sidebar mode',
        sidebarModeAt: 'Sidebar mode: {mode} · click to toggle',
        modeTree: 'Session tree',
        modeNative: 'Native list',
        hintTitle: 'Tree mode replaced the native session list',
        hint: 'Native search/grouping/pin/drag and row menus are unavailable. Use the bottom-left "Native list / Show session tree" toggle to switch back. Right-click a session for: open / fork / summarize / rename / archive / copy ID / as context.',
        hintOk: 'Got it',
        root: 'Workspace root',
        current: 'current',
        badgeRunning: 'Running',
        badgeWaiting: 'To answer',
        badgeUnread: 'Unread',
        badgeRunningAt: 'Session is running',
        badgeWaitingAt: 'Session is waiting for your answer',
        badgeUnreadAt: 'Session finished, not read yet',
        children: 'Child sessions',
        childBadge: '{n} children',
        moreChildren: '{n} more',
        lessChildren: 'Collapse',
        moreSiblings: '{n} more in this layer',
        lessSiblings: 'Collapse this layer',
        noChildren: 'No child sessions',
        empty: 'No sessions in this workspace yet.',
        onlyRelations: 'Session relations only · knowledge on the map',
        treeEmptyHint: 'Open the full map for an overview.',
        mapTitle: 'Session Map',
        workspaceSwitcher: 'Switch workspace',
        workspaceCurrent: 'current',
        workspaceFollow: 'Back to current workspace',
        workspaceSwitchToast: 'Switched to workspace "{title}"',
        search: 'Search sessions and knowledge…',
        filterAll: 'All',
        filterSession: 'Sessions',
        filterRunning: 'Running',
        filterArchived: 'Archived',
        filterKnowledge: 'Knowledge',
        filterUnread: 'Unread',
        markAllRead: 'Mark all read',
        markUnread: 'Mark as unread',
        markRead: 'Mark as read',
        unreadSummary: '{n} unread',
        unreadBadgeTitle: '{n} unread sessions',
        toastMarkedAllRead: 'All marked as read',
        zoomIn: 'Zoom in',
        zoomOut: 'Zoom out',
        fit: 'Fit',
        autoLayout: 'Auto layout',
        refresh: 'Refresh',
        settings: 'Settings',
        back: 'Back to session',
        loading: 'Loading…',
        hostError: 'Host channel unavailable: ',
        retry: 'Retry',
        nodesEdges: '{n} nodes / {e} edges',
        knowledgeCount: '{n} knowledge',
        indexing: 'Indexing references {done}/{total}',
        indexed: 'References indexed',
        legendFork: 'Fork',
        legendKnowledge: 'Knowledge',
        legendReference: 'Reference',
        legendParent: 'Parent/Attach',
        rootTag: 'Workspace root',
        attachToast: 'Attached under "{title}"',
        reparentToast: 'Re-attached under "{title}"',
        detachToast: 'Detached from parent',
        attachHint: 'Release to attach under "{title}"',
        detach: 'Detach from parent',
        emptyMap: 'No sessions to show in this workspace',
        emptyMapHint: 'Click "Back to session" to start a conversation, or fork a child from a session node.',
        blankSession: 'New session',
        noMatch: 'No matching nodes',
        fork: 'Fork session',
        summarize: 'Summarize knowledge',
        rename: 'Rename',
        archive: 'Archive',
        unarchive: 'Unarchive',
        copyId: 'Copy session ID',
        asContext: 'Use as context',
        open: 'Open session',
        openKnowledge: 'Open knowledge',
        deleteKnowledge: 'Delete knowledge',
        collapse: 'Collapse',
        expand: 'Expand',
        untitled: '(untitled)',
        archivedTag: 'archived',
        knowledgeTag: 'knowledge',
        sessionTag: 'session',
        toastCopiedMention: 'Reference copied; paste it into a session composer to create a reference edge',
        toastCopiedId: 'Session ID copied',
        toastCopiedPath: '@ reference copied',
        toastForked: 'Child session forked',
        toastEmptyChild: 'Empty child session created',
        toastSaved: 'Knowledge saved',
        toastRenamed: 'Renamed',
        toastArchived: 'Archived',
        toastUnarchived: 'Unarchived',
        toastAutoLayout: 'Layout reset',
        toastCancelled: 'Cancelled',
        toastRefreshed: 'Refreshed',
        toastDeleted: 'Moved to trash',
        forkTitle: 'Cannot fork session',
        forkBlankTitle: 'This session has no completed turn',
        forkBlankBody: 'fork cannot inherit context. Cancel, or manually create a child session with empty context (attached to the workspace root, no history).',
        forkBlankConfirm: 'Create empty child session',
        forkMigration: 'Open the source session first to finish its format migration, then fork.',
        forkUnavailable: 'This session cannot be forked yet (no completed turn).',
        forkAttachFailed: 'The child session was created but could not be attached to the workspace. Check the workspace list.',
        forkArchivedTitle: 'This session is archived',
        forkArchivedBody: 'The fork child is an independent session. Continue?',
        forkFailed: 'Fork failed: {message}',
        forkNoSession: 'Source session not found.',
        forkRenameFailed: 'Child session created, but its default title could not be set.',
        generateTitle: 'Summarize knowledge',
        generateFor: 'Source: {title}',
        generateTopic: 'Document title (optional; the model suggests one when empty)',
        generateInstructions: 'Notes / extra instructions (optional)',
        generateHint: 'Long sessions are summarized in segments by the Host; empty model replies are retried with lower effort. You can cancel while generating.',
        generate: 'Generate',
        generating: 'Generating…',
        cancel: 'Cancel',
        previewTitle: 'Preview knowledge draft',
        previewSource: 'Source',
        previewChars: '{n} chars',
        previewTitleField: 'Title',
        save: 'Save',
        saving: 'Saving…',
        saveFailed: 'Save failed: {message}',
        saveLayoutFailed: 'Failed to save layout: {message}',
        generateFailed: 'Generation failed: {message}',
        readFailed: 'Cannot read knowledge: {message}',
        copyMention: 'Copy @ reference',
        close: 'Close',
        settingsTitle: 'Session Map settings',
        settingsSidebar: 'Sidebar mode',
        settingsTree: 'Tree (replace native list)',
        settingsNative: 'Native list',
        settingsShowArchived: 'Show archived sessions (dimmed in map and sidebar tree)',
        settingsShowSubagents: 'Show subagent sessions',
        settingsSmartNative: 'Tidy Workspace groups when returning to the native list',
        settingsSmartNativeHint: 'Only Workspaces with a running, unread, or waiting session stay open; the rest fold. This overwrites your manual expand/collapse memory.',
        settingsSmartNativeKeepCurrent: 'Always expand the current Workspace (even when it is idle)',
        settingsKnowledgeDir: 'Knowledge directory',
        settingsDataDir: 'Data directory',
        settingsWorkspace: 'Current workspace',
        settingsFollowHost: 'Language and theme follow DSH; zoom/filter preferences live in localStorage.',
        settingsDefault: '(default) session-map-knowledge',
        hostManaged: 'managed by Host ($DSH_HOME/session-map)',
        resetLayout: 'Reset layout',
        confirmAutoLayoutTitle: 'Auto layout',
        confirmAutoLayoutBody: 'This clears all manual positions and re-lays out every node. Continue?',
        confirm: 'Confirm',
        ok: 'OK',
        archivedOpenTitle: 'Session is archived',
        archivedOpenBody: 'Unarchive and open it?',
        archivedOpenConfirm: 'Unarchive and open',
        renameTitle: 'Rename session',
        renamePlaceholder: 'Enter a new session title',
        renameConfirm: 'Save',
        deleteKnowledgeTitle: 'Delete knowledge',
        deleteKnowledgeBody: 'The file is moved to the .trash folder. Continue?',
        delete: 'Delete',
        notReady: 'Map data is not ready',
        viewportTitle: 'View',
        statusSelected: 'Selected: {title}',
        cardChildCount: '{n} children',
        refFrom: 'reference',
        // ---- knowledge UX v2 (docs/usage.md#knowledge) ----------------------
        generateDefaultInstructions: DEFAULT_GENERATE_INSTRUCTIONS_EN,
        pendingKnowledgeTitle: 'Knowledge entry (generating)',
        toastKnowledgeGenerating: 'The knowledge entry is still being generated. Please wait.',
        toastKnowledgeSaved: 'Knowledge saved — double-click the card to read it in the native preview',
        generateRetryHint: 'Right-click the session and choose "Summarize knowledge" to retry',
        knowledgeUnreadTitle: 'Unread knowledge entry',
        knowledgeUnreadBadgeTitle: '{n} unread knowledge entries',
        editKnowledge: 'Edit',
        knowledgeEditorTitle: 'Edit knowledge entry',
        knowledgeDraftEditorTitle: 'Save generated knowledge',
        generatedPleaseSave: 'The knowledge draft is ready — review and save it',
        toastKnowledgeUpdated: 'Knowledge updated',
        toastNativePreviewUnavailable: 'Native document preview is unavailable; opened in the editor instead',
        toastNotKnowledgeDoc: 'Only Markdown documents inside the knowledge directory can be edited',
        knowledgeNotFound: 'Knowledge entry not found',
        adoptKnowledge: 'Adopt as knowledge of this session',
        toastAdopted: 'Adopted as a knowledge entry of this session',
        adoptFailed: 'Adopt failed: {message}',
        // ---- canvas right-click → add existing knowledge ------------------------
        addExistingKnowledge: 'Add existing knowledge',
        pickKnowledgeTitle: 'Add existing knowledge',
        pickKnowledgeFailed: 'Could not add the knowledge entry: {message}',
        pickKnowledgeInvalidPath: 'Pick a Markdown file',
        browseHint:
          'Browse this machine and pick a Markdown file. It is copied into this workspace knowledge directory; the original is neither moved nor modified. The new knowledge card appears where you right-clicked.',
        browseUp: 'Up',
        browseShortcutWorkspace: 'Workspace',
        browseShortcutKnowledge: 'Knowledge directory',
        browseShortcutHome: 'Home',
        browseShortcutDesktop: 'Desktop',
        browseShortcutDocuments: 'Documents',
        browseShortcutDownloads: 'Downloads',
        browseRefresh: 'Refresh',
        browseAddress: 'Path (type an absolute path, then Enter)',
        browseThisPc: 'This PC',
        browseEmptyFolder: 'No folders or Markdown files in this folder',
        browseOnlyMarkdown: 'Only folders and .md files are listed; the original file is copied, never moved or modified.',
        browseLoading: 'Reading the folder…',
        browseLoadFailed: 'Could not read this folder: {message}',
        browseForbidden: 'No permission to open this folder: {message}',
        browseSelected: 'Selected: {path}',
        browseConfirm: 'Add',
        toastKnowledgeAdded: 'Knowledge entry added',
        toastKnowledgeAttached: 'Knowledge entry added under “{title}”',
        toastKnowledgeExists: 'That file is already a knowledge entry',
        // ---- `@` mention menu 「知识」 category (docs/usage.md#mention-knowledge-in-chat) --
        knowledgeSection: 'Knowledge',
      },
    }

    function currentLocale(ctx) {
      try {
        const snap = ctx?.locale?.getSnapshot?.()
        return snap?.active ?? 'zh'
      } catch {
        return 'zh'
      }
    }

    function makeT(ctx) {
      return (key, params) => {
        const lang = currentLocale(ctx)
        const dict = DICT[lang] ?? DICT.zh
        let value = dict[key]
        if (value === undefined) value = DICT.zh[key]
        if (value === undefined) return key
        if (typeof value === 'function') return value(params)
        if (params && typeof value === 'string') {
          return value.replace(/\{(\w+)\}/g, (match, name) => (params[name] === undefined ? match : String(params[name])))
        }
        return value
      }
    }

    // ---------------------------------------------------------------- 2. pure utils
    function normPath(value) {
      if (typeof value !== 'string') return ''
      return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    }

    function titleOf(row) {
      if (!row) return ''
      const title = row.displayTitle ?? row.title
      if (typeof title === 'string' && title.trim() !== '') return title
      return typeof row.id === 'string' ? row.id : ''
    }

    /** UTF-8 byte length without allocating a full byte array when TextEncoder exists. */
    function utf8ByteLength(value) {
      const text = String(value ?? '')
      if (typeof TextEncoder === 'function') {
        try {
          return new TextEncoder().encode(text).length
        } catch {
          /* fall through to the encodeURIComponent estimate */
        }
      }
      try {
        return encodeURIComponent(text).replace(/%[0-9A-Fa-f]{2}/g, 'x').length
      } catch {
        return text.length
      }
    }

    /** Truncate at a code-point boundary so no multi-byte character is split. */
    function truncateUtf8(value, maxBytes) {
      const text = String(value ?? '')
      const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0
      if (limit <= 0) return ''
      if (utf8ByteLength(text) <= limit) return text
      let result = ''
      let used = 0
      for (const char of text) {
        const code = char.codePointAt(0) ?? 0
        const size = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4
        if (used + size > limit) break
        used += size
        result += char
      }
      return result
    }

    /** Local-time `YYYY-MM-DD HH:mm:ss` (the Host uses the same `{time}` format). */
    function formatChildTitleTime(value) {
      const date = value instanceof Date ? value : Number.isFinite(value) ? new Date(value) : new Date()
      const pad = (number) => String(number).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    }

    /** Host template rule: a valid template must contain `{time}`; otherwise use the default. */
    function normalizeChildTitleTemplate(template) {
      const raw = typeof template === 'string' ? template.trim() : ''
      return raw !== '' && raw.includes('{time}') ? raw : DEFAULT_CHILD_TITLE_TEMPLATE
    }

    /**
     * Local fallback for `fork.childCreated`. Mirrors the Host template
     * (`lib/titler.js::buildChildTitle`): `{parent}的子会话 {time}` with a
     * second-precision `{time}`, parent truncated first so the whole title stays
     * inside the native byte budget; an empty parent drops `{parent}` plus a directly
     * following `的` (→ `子会话 YYYY-MM-DD HH:mm:ss`).
     */
    function buildChildDefaultTitle(parentTitle, options = {}) {
      const template = normalizeChildTitleTemplate(options.template)
      const stamp = formatChildTitleTime(options.now)
      const limit = Number.isFinite(options.maxBytes) ? Math.max(0, Math.floor(options.maxBytes)) : CHILD_TITLE_BYTE_LIMIT
      const clean = (value) =>
        String(value ?? '')
          .replace(/[\r\n]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      const withTime = template.replaceAll('{time}', stamp)
      const parent = clean(parentTitle)
      if (!withTime.includes('{parent}')) return truncateUtf8(clean(withTime), limit)
      if (parent === '') {
        return truncateUtf8(clean(withTime.replace('{parent}的', '').replace('{parent}', '')), limit)
      }
      const outsideBytes = utf8ByteLength(withTime) - utf8ByteLength('{parent}')
      const parentBudget = Math.max(0, limit - outsideBytes)
      const composed = withTime.replace('{parent}', truncateUtf8(parent, parentBudget))
      return truncateUtf8(clean(composed), limit)
    }

    /**
     * Native rename: prefer the ClientSessions convenience method when a future build
     * exposes it, otherwise use the documented `sessions.manager.rename`
     * (`sessions` service). Returns the Remote result.
     */
    function sessionRename(ctx, sessionId, title) {
      const sessions = ctx?.get?.('sessions')
      if (typeof sessions?.rename === 'function') return sessions.rename(sessionId, title)
      if (typeof sessions?.manager?.rename === 'function') return sessions.manager.rename(sessionId, title)
      const unavailable = new Error('sessions.rename unavailable')
      unavailable.code = 'E_TRANSPORT'
      throw unavailable
    }

    /** Apply a title through native rename; rejects on a `{ok:false}` Remote result. */
    async function renameSessionTitle(ctx, sessionId, title) {
      const result = await sessionRename(ctx, sessionId, title)
      if (result && result.ok === false) {
        const failure = new Error(result.error?.message ?? 'rename failed')
        failure.code = result.error?.code ?? 'E_RENAME'
        failure.details = result.error?.details ?? {}
        throw failure
      }
      return result
    }

    /**
     * Host fallback path for first-message auto titles: `map.delta.titleUpdates`
     * carries titles the Host could not rename directly. Native rename updates the
     * client projection, so no local title cache needs invalidating.
     */
    async function applyTitleUpdates(ctx, updates) {
      for (const update of Array.isArray(updates) ? updates : []) {
        const sessionId = typeof update?.sessionId === 'string' ? update.sessionId : ''
        const title = typeof update?.title === 'string' ? update.title.trim() : ''
        if (sessionId === '' || title === '') continue
        try {
          await renameSessionTitle(ctx, sessionId, title)
        } catch (error) {
          console.warn('[dsh-session-mapper] title update apply failed:', error)
        }
      }
    }

    function formatDate(ts) {
      if (!Number.isFinite(ts) || ts <= 0) return ''
      try {
        const d = new Date(ts)
        const now = new Date()
        const sameDay = d.toDateString() === now.toDateString()
        if (sameDay) return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
        return `${d.getMonth() + 1}/${d.getDate()}`
      } catch {
        return ''
      }
    }

    /**
     * The two text lines of a knowledge card.
     *
     * Canvas-added knowledge (no frontmatter `source`, i.e. a file the user picked in the
     * explorer) is identified by its file name: the FILE NAME is the primary line and the
     * auto-derived knowledge title becomes the small line (field feedback).
     * Generated / session-adopted knowledge keeps its human title in front and the file
     * name underneath. Pending placeholders are handled by the caller.
     *
     * @param {{title?: string, path?: string, source?: object|null}} node
     * @returns {{fileNameFirst: boolean, primary: string, secondary: string, fileName: string}}
     */
    function knowledgeCardLabels(node = {}) {
      const rawPath = typeof node?.path === 'string' ? node.path.replace(/\\/gu, '/') : ''
      const fileName = rawPath === '' ? '' : (rawPath.split('/').pop() ?? '')
      const title = typeof node?.title === 'string' ? node.title : ''
      const fileNameFirst = fileName !== '' && !node?.source
      return fileNameFirst
        ? { fileNameFirst: true, primary: fileName, secondary: title, fileName }
        : { fileNameFirst: false, primary: title, secondary: fileName, fileName }
    }

    function formatRelative(ts) {
      if (!Number.isFinite(ts) || ts <= 0) return ''
      const delta = Date.now() - ts
      if (delta < 60_000) return '刚刚'
      if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`
      if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前`
      return formatDate(ts)
    }

    // -------------------------------- `@` knowledge mention source (pure helpers)
    // Contract: docs/usage.md#mention-knowledge-in-chat Clicking a 「知识」 candidate inserts
    // the NATIVE `@file` reference, so the mention grammar must match the platform's
    // `formatFileMention` byte for byte: whitespace → `@"path"`, and any path the editor
    // grammar cannot represent (control chars / double quote) yields `undefined`.
    // Relative-age wording is client-side only (not the Host locale catalogue).
    const KNOWLEDGE_AGE_TEXT = {
      zh: { now: '刚刚', minutes: (n) => `${n} 分钟前`, hours: (n) => `${n} 小时前`, days: (n) => `${n} 天前` },
      en: { now: 'just now', minutes: (n) => `${n} min ago`, hours: (n) => `${n} h ago`, days: (n) => `${n} d ago` },
    }
    const KNOWLEDGE_DAY_MS = 86_400_000
    const KNOWLEDGE_ABSOLUTE_AFTER_MS = 30 * KNOWLEDGE_DAY_MS

    /** Coerce a knowledge timestamp (epoch ms, numeric string, or ISO date) to ms. */
    function knowledgeTimestampOf(value) {
      if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
      if (typeof value !== 'string' || value.trim() === '') return undefined
      const numeric = Number(value)
      if (Number.isFinite(numeric)) return numeric
      const parsed = Date.parse(value)
      return Number.isFinite(parsed) ? parsed : undefined
    }

    /** Local `YYYY-MM-DD` (the absolute fallback of the relative-age ladder). */
    function formatKnowledgeDate(ts) {
      try {
        const date = new Date(ts)
        const pad = (value) => String(value).padStart(2, '0')
        return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
      } catch {
        return ''
      }
    }

    /**
     * Relative knowledge age: 刚刚 / N 分钟前 / N 小时前 / N 天前 / YYYY-MM-DD
     * (`just now` / `N min ago` / … for English). Invalid/missing timestamps → `''`
     * so the candidate description can omit the age cleanly.
     * @param {string|number} updatedAt - `updatedAt` from `knowledge.list`.
     * @param {number} [now] - reference instant (defaults to `Date.now()`).
     * @param {string} [lang] - `'zh'` (default) or `'en'`.
     * @returns {string}
     */
    function formatKnowledgeAge(updatedAt, now, lang) {
      const ts = knowledgeTimestampOf(updatedAt)
      // Epoch/zero is the Host's "no timestamp" fallback — never render 1970-01-01.
      if (ts === undefined || ts <= 0) return ''
      const reference = Number.isFinite(now) ? now : Date.now()
      const delta = reference - ts
      const text = KNOWLEDGE_AGE_TEXT[lang] ?? KNOWLEDGE_AGE_TEXT.zh
      if (delta < 60_000) return text.now
      if (delta < 3_600_000) return text.minutes(Math.floor(delta / 60_000))
      if (delta < KNOWLEDGE_DAY_MS) return text.hours(Math.floor(delta / 3_600_000))
      if (delta < KNOWLEDGE_ABSOLUTE_AFTER_MS) return text.days(Math.floor(delta / KNOWLEDGE_DAY_MS))
      return formatKnowledgeDate(ts)
    }

    /** Workspace-relative POSIX spelling used by mentions and candidate payloads. */
    function normalizeKnowledgePath(path) {
      if (typeof path !== 'string') return ''
      return path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
    }

    /**
     * Format a workspace-relative knowledge path as the native `@file` mention
     * (`@path` / `@"path"`). Returns `undefined` for a path the editor's reference
     * grammar cannot represent safely.
     * @param {string} path - workspace-relative POSIX path.
     * @returns {string|undefined}
     */
    function formatKnowledgeMention(path) {
      const normalized = normalizeKnowledgePath(path)
      if (normalized === '') return undefined
      if (/[\u0000-\u001f\u007f-\u009f"]/u.test(normalized)) return undefined
      if (!/\s/u.test(normalized)) return `@${normalized}`
      return `@"${normalized}"`
    }

    /**
     * Filter Host `knowledge.list` items by a user query: case-insensitive substring
     * match on title OR workspace-relative path, preserving the Host order
     * (`updatedAt` descending). An empty/blank query keeps every item.
     * Pure: also used by unit tests through `__dsm_model`.
     * @param {Array<object>} items
     * @param {string} [query]
     * @returns {Array<object>}
     */
    function filterKnowledgeEntries(items, query) {
      const list = Array.isArray(items) ? items.filter((item) => item !== null && typeof item === 'object') : []
      const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
      if (needle === '') return list
      return list.filter((item) => {
        const title = typeof item?.title === 'string' ? item.title : ''
        const relativePath = typeof item?.path === 'string' ? item.path : ''
        return title.toLowerCase().includes(needle) || relativePath.toLowerCase().includes(needle)
      })
    }

    /**
     * Project knowledge entries as `@` menu candidates (docs/reference.md): name = title,
     * description = `<relative age> · <workspace-relative path>`, icon `file`.
     * The JSON `value` is the pick payload understood by
     * `parseKnowledgeMentionCandidate`.
     * @param {Array<object>} items - already filtered, Host-ordered entries.
     * @param {{section?: string, now?: number, lang?: string, limit?: number}} [options]
     * @returns {Array<{name: string, description: string, icon: string, section: string, value: string}>}
     */
    function knowledgeMentionCandidates(items, options = {}) {
      const list = Array.isArray(items) ? items : []
      const section = typeof options?.section === 'string' ? options.section : ''
      const now = Number.isFinite(options?.now) ? options.now : Date.now()
      const lang = options?.lang === 'en' ? 'en' : 'zh'
      const limit = Number.isFinite(options?.limit) ? Math.max(0, Math.floor(options.limit)) : KNOWLEDGE_MENTION_LIMIT
      const candidates = []
      for (const item of list) {
        if (candidates.length >= limit) break
        const id = typeof item?.id === 'string' ? item.id : ''
        const relativePath = normalizeKnowledgePath(item?.path)
        if (id === '' || relativePath === '') continue
        const mention = formatKnowledgeMention(relativePath)
        if (mention === undefined) continue
        const title = typeof item?.title === 'string' && item.title.trim() !== '' ? item.title.trim() : relativePath
        const age = formatKnowledgeAge(item?.updatedAt, now, lang)
        candidates.push({
          name: title,
          description: age === '' ? relativePath : `${age} · ${relativePath}`,
          icon: 'file',
          section,
          value: JSON.stringify({ kind: 'knowledge', id, title, path: relativePath, mention }),
        })
      }
      return candidates
    }

    /**
     * Parse one candidate `value` produced by `knowledgeMentionCandidates`.
     * @param {unknown} value - JSON string.
     * @returns {{id: string, title: string, path: string, mention: string}|undefined}
     */
    function parseKnowledgeMentionCandidate(value) {
      if (typeof value !== 'string' || value === '') return undefined
      try {
        const parsed = JSON.parse(value)
        if (parsed === null || typeof parsed !== 'object' || parsed.kind !== 'knowledge') return undefined
        if (typeof parsed.id !== 'string' || parsed.id === '') return undefined
        if (typeof parsed.title !== 'string') return undefined
        if (typeof parsed.path !== 'string' || parsed.path === '') return undefined
        if (typeof parsed.mention !== 'string' || parsed.mention === '') return undefined
        return { id: parsed.id, title: parsed.title, path: parsed.path, mention: parsed.mention }
      } catch {
        return undefined
      }
    }

    function clamp(value, min, max) {
      if (!Number.isFinite(value)) return min
      return Math.min(max, Math.max(min, value))
    }

    let uidSeq = 0
    function uid(prefix) {
      uidSeq += 1
      return `${prefix ?? 'id'}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}_${uidSeq}`
    }

    function hashString(text) {
      let hash = 5381
      const str = String(text ?? '')
      for (let i = 0; i < str.length; i += 1) hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0
      return (hash >>> 0).toString(16)
    }

    // ---------------------------------------------------------------- 2b. unread model (pure)
    /**
     * Normalize one read/activity timestamp. Missing / null / unparseable / <= 0 → 0.
     * (`finiteTime` is declared later in the file; function declarations hoist.)
     */
    function readTimestampOf(value) {
      const timestamp = finiteTime(value)
      return timestamp !== undefined && timestamp > 0 ? timestamp : 0
    }

    /**
     * Effective reads = max(host reads, optimistic local reads). Local optimistic
     * writes never regress when a stale `map.load`/`map.delta` arrives.
     *
     * @param {object} [hostReads]        `{sessionId: at}` from the Host sidecar
     * @param {object} [optimisticReads]  `{sessionId: at}` written by this page
     * @returns {object} `{sessionId: at}`
     */
    function mergeReads(hostReads, optimisticReads) {
      const merged = {}
      for (const source of [hostReads, optimisticReads]) {
        if (!source || typeof source !== 'object') continue
        for (const [sessionId, raw] of Object.entries(source)) {
          if (typeof sessionId !== 'string' || sessionId === '') continue
          const at = readTimestampOf(raw)
          if (at <= 0) continue
          if (at > (merged[sessionId] ?? 0)) merged[sessionId] = at
        }
      }
      return merged
    }

    /** Drop optimistic entries the Host has already caught up with (keeps the map small). */
    function pruneOptimisticReads(hostReads, optimisticReads) {
      const pruned = {}
      if (!optimisticReads || typeof optimisticReads !== 'object') return pruned
      for (const [sessionId, raw] of Object.entries(optimisticReads)) {
        const at = readTimestampOf(raw)
        if (at <= 0) continue
        if (at > readTimestampOf(hostReads?.[sessionId])) pruned[sessionId] = at
      }
      return pruned
    }

    // ------------------------------------------------ manual unread (docs/reference.md)
    /**
     * Effective manual-unread map = Host sidecar `manualUnread` ∪ page-local
     * "mark as unread" intents, with page-local "mark as read" intents masking any
     * entry that is not newer than the clear. Manual unread is a sticky user flag: it
     * is independent of `activity`/`reads`, may include the current session and is
     * never filtered by blank/subagent/archived (§8A.3).
     *
     * Pure: same input → same output (also used by unit tests via `__dsm_model`).
     *
     * @param {object} [hostManual]          `{sessionId: markedAt}` from map.load/delta
     * @param {object} [optimisticMarks]     page-local marks `{sessionId: markedAt}`
     * @param {object} [optimisticClears]    page-local clears `{sessionId: clearedAt}`
     * @returns {object} `{sessionId: markedAt}`
     */
    function mergeManualUnread(hostManual, optimisticMarks, optimisticClears) {
      const merged = {}
      for (const source of [hostManual, optimisticMarks]) {
        if (!source || typeof source !== 'object') continue
        for (const [sessionId, raw] of Object.entries(source)) {
          if (typeof sessionId !== 'string' || sessionId === '') continue
          const at = readTimestampOf(raw)
          if (at <= 0) continue
          if (at > (merged[sessionId] ?? 0)) merged[sessionId] = at
        }
      }
      if (optimisticClears && typeof optimisticClears === 'object') {
        for (const [sessionId, raw] of Object.entries(optimisticClears)) {
          const at = readTimestampOf(raw)
          if (at <= 0) continue
          if (at >= (merged[sessionId] ?? 0)) delete merged[sessionId]
        }
      }
      return merged
    }

    /**
     * Drop local mark intents the Host snapshot supersedes.
     *
     * Host snapshots are authoritative — also for REMOVALS made by another path
     * (another window's 「标为已读」, a direct `map.markRead{clearManual:true}`, or
     * `map.markAllRead`). A local mark must never outlive such a clear just because we
     * keep `optimisticManualUnread` until a page reload (Desktop repro 2026-11-09).
     *
     * The clock rule keeps a STALE snapshot from dropping a fresh mark:
     *  - Host lists the session → its timestamp wins once it is not older than the
     *    local mark (an older Host value keeps the newer local mark);
     *  - Host does not list it → only a snapshot taken AFTER the local mark may drop
     *    it. Extra guard: when we know our `map.markUnread` RPC succeeded
     *    (`options.acknowledged[id]`), the snapshot must also have been requested
     *    after that acknowledgement — a snapshot started before our write cannot prove
     *    the flag is absent Host-side (avoids a 3–5s green-dot flicker).
     *
     * @param {object} [hostManual]              snapshot `manualUnread`
     * @param {object} [optimisticMarks]         page-local marks `{sessionId: markedAt}`
     * @param {{snapshotAt?:number, acknowledged?:object}} [options]
     *   `snapshotAt`: when the snapshot request was taken; `acknowledged`: marks whose
     *   `map.markUnread` already succeeded `{sessionId: ackedAt}`.
     * @returns {object} surviving local marks
     */
    function pruneOptimisticManualUnread(hostManual, optimisticMarks, options = {}) {
      const pruned = {}
      if (!optimisticMarks || typeof optimisticMarks !== 'object') return pruned
      const snapshotAt = readTimestampOf(options?.snapshotAt)
      const acknowledged =
        options?.acknowledged && typeof options.acknowledged === 'object' ? options.acknowledged : {}
      for (const [sessionId, raw] of Object.entries(optimisticMarks)) {
        const at = readTimestampOf(raw)
        if (at <= 0) continue
        const hostAt = readTimestampOf(hostManual?.[sessionId])
        if (hostAt > 0) {
          // Host lists it: keep the local intent only while it is strictly newer.
          if (hostAt >= at) continue
          pruned[sessionId] = at
          continue
        }
        // Host does not list it: inert unless the snapshot is newer than the mark.
        if (snapshotAt <= at) {
          pruned[sessionId] = at
          continue
        }
        // …and unless it may have been requested before our write was acknowledged.
        const ackedAt = readTimestampOf(acknowledged[sessionId])
        if (ackedAt <= 0 || ackedAt >= snapshotAt) {
          pruned[sessionId] = at
          continue
        }
        // Snapshot requested after our confirmed write still lacks the id → cleared
        // elsewhere (another window / markAllRead) → drop the optimistic mark.
      }
      return pruned
    }

    /**
     * Drop local clear intents once the Host caught up: either the sidecar no longer
     * lists the session (clear applied) or it lists a NEWER mark (another page/device
     * marked it after our clear). A stale sidecar entry keeps the clear alive so a
     * failed/slow `map.markRead{clearManual}` can never resurrect the green dot.
     */
    function pruneOptimisticManualClears(hostManual, optimisticClears) {
      const pruned = {}
      if (!optimisticClears || typeof optimisticClears !== 'object') return pruned
      for (const [sessionId, raw] of Object.entries(optimisticClears)) {
        const at = readTimestampOf(raw)
        if (at <= 0) continue
        const hostAt = readTimestampOf(hostManual?.[sessionId])
        if (hostAt <= 0 || hostAt > at) continue
        pruned[sessionId] = at
      }
      return pruned
    }

    /** Timestamp shown by `data-dsm-unread-at` for an auto (turn end) or manual entry. */
    function unreadEntryAt(entry) {
      if (!entry || typeof entry !== 'object') return 0
      const turnEndAt = readTimestampOf(entry.lastTurnEndAt)
      return turnEndAt > 0 ? turnEndAt : readTimestampOf(entry.markedAt)
    }

    /** Sidebar-entry badge label: `99+` above 99, otherwise the plain count. */
    function unreadBadgeLabel(count) {
      const value = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0
      return value > 99 ? '99+' : String(value)
    }

    /**
     * THE unread rule (docs/usage.md#status-waiting-and-unread / docs/reference.md):
     *
     *   !blank && id !== current && (showSubagents || origin !== 'subagent')
     *   && (showArchived || !archived) && activity[id].lastTurnEndReason === 'completed'
     *   && activity[id].lastTurnEndAt > max(reads[id] ?? 0, baselineAt)
     *
     * Manual flags are sticky but also visibility-aware: they only count for a known,
     * displayable session row (see the manual loop below).
     *
     * Pure: same input → same output (also used by unit tests via `__dsm_model`).
     *
     * @param {object} input
     * @param {Array|object} [input.sessions]   session rows (array) or byId map
     * @param {object} [input.activity]         `{sessionId:{lastTurnEndAt,lastTurnEndReason}}`
     * @param {object} [input.reads]            effective reads (`mergeReads` output is fine)
     * @param {number} [input.baselineAt]       `unreadBaselineAt` (feature enable time)
     * @param {string} [input.currentSessionId]
     * @param {boolean} [input.showSubagents]
     * @param {boolean} [input.showArchived]    false → hide archived from the count too
     * @param {Iterable<string>|Set<string>} [input.archivedSessionIds]
     * @param {object} [input.manualUnread]     effective manual-unread map (`mergeManualUnread` output, §8A)
     * @returns {{ids: string[], count: number, byId: object, manualIds: string[]}}
     */
    function computeUnreadSessions(input = {}) {
      const rowsInput = input?.sessions
      const rows = Array.isArray(rowsInput)
        ? rowsInput
        : rowsInput && typeof rowsInput === 'object'
          ? Object.values(rowsInput)
          : []
      const activity = input?.activity && typeof input.activity === 'object' ? input.activity : {}
      const reads = input?.reads && typeof input.reads === 'object' ? input.reads : {}
      const baselineAt = readTimestampOf(input?.baselineAt)
      const currentSessionId = typeof input?.currentSessionId === 'string' ? input.currentSessionId : undefined
      const showSubagents = input?.showSubagents === true
      const showArchived = input?.showArchived !== false
      const archivedInput = input?.archivedSessionIds
      const archived = archivedInput instanceof Set
        ? archivedInput
        : new Set(Array.isArray(archivedInput) ? archivedInput : [])
      const rowsById = new Map()
      const ids = []
      const byId = {}
      for (const row of rows) {
        if (!row || typeof row.id !== 'string' || row.id === '') continue
        rowsById.set(row.id, row)
        if (row.blank === true) continue
        if (row.id === currentSessionId) continue
        if (!showSubagents && row.origin === 'subagent') continue
        if (!showArchived && archived.has(row.id)) continue
        const entry = activity[row.id]
        if (!entry || typeof entry !== 'object') continue
        if (entry.lastTurnEndReason !== 'completed') continue
        const lastTurnEndAt = readTimestampOf(entry.lastTurnEndAt)
        if (lastTurnEndAt <= 0) continue
        const readAt = Math.max(readTimestampOf(reads[row.id]), baselineAt)
        if (lastTurnEndAt <= readAt) continue
        ids.push(row.id)
        byId[row.id] = { lastTurnEndAt, lastTurnEndReason: 'completed', readAt }
      }
      // Manual unread (§8A.3) is a sticky user flag on a session: it still counts only
      // when that session is actually DISPLAYABLE under the current view settings.
      // Otherwise the badge would exceed the number of visible unread dots (e.g. a
      // manual flag on an archived session while 「显示归档会话」 is off — the real
      // 5-vs-4 report). Rules: a known session row is required (stale flags for deleted
      // sessions never count), blank rows never render as list rows, subagents need
      // showSubagents, archived need showArchived. The current session is allowed
      // (manual marking the open session is a deliberate user action).
      const manualUnread = input?.manualUnread && typeof input.manualUnread === 'object' ? input.manualUnread : {}
      const manualIds = []
      for (const [sessionId, raw] of Object.entries(manualUnread)) {
        if (typeof sessionId !== 'string' || sessionId === '') continue
        const markedAt = readTimestampOf(raw)
        if (markedAt <= 0) continue
        const row = rowsById.get(sessionId)
        if (!row) continue
        if (row.blank === true) continue
        if (!showSubagents && row.origin === 'subagent') continue
        if (!showArchived && archived.has(sessionId)) continue
        manualIds.push(sessionId)
        if (byId[sessionId]) byId[sessionId] = { ...byId[sessionId], manual: true, markedAt }
        else {
          ids.push(sessionId)
          byId[sessionId] = { manual: true, markedAt }
        }
      }
      ids.sort()
      manualIds.sort()
      return { ids, count: ids.length, byId, manualIds }
    }

    function readUiPrefs() {
      try {
        const raw = localStorage.getItem(LS_KEY)
        const parsed = raw ? JSON.parse(raw) : {}
        return parsed && typeof parsed === 'object' ? parsed : {}
      } catch {
        return {}
      }
    }

    function writeUiPrefs(patch) {
      try {
        const next = { ...readUiPrefs(), ...(patch ?? {}) }
        localStorage.setItem(LS_KEY, JSON.stringify(next))
        return next
      } catch {
        return patch ?? {}
      }
    }

    async function copyText(text) {
      const value = String(text ?? '')
      try {
        if (navigator?.clipboard?.writeText) {
          await navigator.clipboard.writeText(value)
          return true
        }
      } catch {
        /* fall through */
      }
      try {
        const area = document.createElement('textarea')
        area.value = value
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.left = '-9999px'
        document.body.appendChild(area)
        area.select()
        const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
        area.remove()
        return Boolean(ok)
      } catch {
        return false
      }
    }

    function createStore(initial) {
      let state = initial
      const listeners = new Set()
      const store = {
        getSnapshot: () => state,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        set(patch) {
          const next = typeof patch === 'function' ? patch(state) : patch
          if (next === state) return
          state = next
          for (const listener of [...listeners]) {
            try {
              listener()
            } catch (error) {
              console.warn('[dsh-session-mapper] store listener failed:', error)
            }
          }
        },
      }
      return store
    }

    function useStore(store) {
      return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
    }

    function useServiceList(ctx, name, fallback) {
      const list = ctx?.get?.(name)?.list
      const subscribe = useCallback((cb) => (typeof list?.subscribe === 'function' ? list.subscribe(cb) : () => {}), [list])
      const getSnapshot = useCallback(() => (typeof list?.getSnapshot === 'function' ? list.getSnapshot() : fallback), [list, fallback])
      return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    }

    function usePanelInfo(ctx) {
      const info = ctx?.layout?.panelInfo
      const subscribe = useCallback((cb) => (typeof info?.subscribe === 'function' ? info.subscribe(cb) : () => {}), [info])
      const getSnapshot = useCallback(() => (typeof info?.getSnapshot === 'function' ? info.getSnapshot() : { activePanelId: null }), [info])
      return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    }

    const EMPTY_SESSIONS = { ids: [], byId: {}, phase: 'pending' }
    const EMPTY_WORKSPACES = { items: [], archivedSessionIds: [], pinnedSessionIds: [] }
    const EMPTY_OBJECT = Object.freeze({})

    function sessionsSnapshot(ctx) {
      try {
        const snap = ctx?.get?.('sessions')?.list?.getSnapshot?.()
        if (snap && snap.byId) return snap
      } catch {
        /* ignore */
      }
      return EMPTY_SESSIONS
    }

    function workspacesSnapshot(ctx) {
      try {
        const snap = ctx?.get?.('workspaces')?.list?.getSnapshot?.()
        if (snap && Array.isArray(snap.items)) return snap
      } catch {
        /* ignore */
      }
      return EMPTY_WORKSPACES
    }

    // Session run state for the status indicator (native `StateDot` design language,
    //): warning (waiting for approval / plan review / answer) > ongoing (AI
    // running) > done (待读 = our sidecar unread) > idle (hidden). `completionUnread`
    // is intentionally not used for the dot (see `sessionStatusLabelKey`).
    // `uiSession.sessionStatus` already merges the running flag with the
    // pending-interaction registry.
    const EMPTY_SESSION_STATUS = new Map()
    // Legacy acceptance hook (`__dsm_test.sessionStatus().waiting`): keeps the original
    // "waiting for the user" subset (question / plan review; approval excluded).
    const WAITING_INTERACTION_KINDS = new Set(['question', 'plan-review'])

    /**
     * Resolve the session-status store across DSH versions.
     *
     * DSH >= 0.2.2-rc.2 registers it as the associated service `uiSession.sessionStatus`
     * (DSH session-status migration notes): reading it without an
     * inject throws, so it is read by its exact service key instead.
     * DSH >= 0.4.0-alpha.1 spells associated keys with `:` (`uiSession:sessionStatus`,
     * DSH cordis associate notes); the dotted spelling
     * is still normalized silently there but will be removed. Try the colon form
     * first, then the dotted form for 0.2.2–0.3, then the pre-0.2.2 member.
     * @param {object} ctx - Client root context
     * @returns {object|undefined} snapshot store with `getSnapshot`/`subscribe`
     */
    function sessionStatusStore(ctx) {
      for (const key of ['uiSession:sessionStatus', 'uiSession.sessionStatus']) {
        try {
          const nested = ctx?.get?.(key)
          if (typeof nested?.getSnapshot === 'function') return nested
        } catch {
          /* not declared / not mounted on this build */
        }
      }
      try {
        const member = ctx?.get?.('uiSession')?.sessionStatus
        if (typeof member?.getSnapshot === 'function') return member
      } catch {
        /* requires inject on newer builds; handled above */
      }
      return undefined
    }

    function useSessionStatus(ctx) {
      const store = sessionStatusStore(ctx)
      const subscribe = useCallback((cb) => (typeof store?.subscribe === 'function' ? store.subscribe(cb) : () => {}), [store])
      const getSnapshot = useCallback(() => (typeof store?.getSnapshot === 'function' ? store.getSnapshot() : EMPTY_SESSION_STATUS), [store])
      return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    }

    /** Imperative variant of `useSessionStatus` for the `__dsm_test` hooks. */
    function sessionStatusSnapshotOf(ctx) {
      try {
        const snapshot = sessionStatusStore(ctx)?.getSnapshot?.()
        if (snapshot && typeof snapshot.get === 'function') return snapshot
      } catch {
        /* ignore */
      }
      return EMPTY_SESSION_STATUS
    }

    /** Session ids that currently wait for the user to answer a question. */
    function waitingSessionIdSet(statusSnapshot) {
      const set = new Set()
      if (!statusSnapshot || typeof statusSnapshot.forEach !== 'function') return set
      statusSnapshot.forEach((status, id) => {
        const kind = status?.pendingInteraction?.kind
        if (typeof id === 'string' && WAITING_INTERACTION_KINDS.has(kind)) set.add(id)
      })
      return set
    }

    /** idle | running | waiting (waiting wins: the agent cannot continue on its own). */
    function sessionStateOf(waitingIds, id, running) {
      if (waitingIds && typeof waitingIds.has === 'function' && waitingIds.has(id)) return 'waiting'
      return running ? 'running' : 'idle'
    }

    /**
     * Map-card state badge: the text pill rendered next to 「当前」 on a session
     * card. At most ONE badge per card, fixed priority
     * `waiting` (待回答) > `running` (运行中) > `unread` (待阅读):
     *   • waiting — `pendingInteraction.kind` is a question / plan review: the agent
     *     is blocked until the user answers (same rule as the orange status dot; a
     *     tool approval keeps its native 等待审批 dot and gets no 「待回答」 pill),
     *   • running — the turn is still streaming,
     *   • unread  — the turn finished and the user has not read it yet (our sidecar
     *     unread model, i.e. the same flag that drives 「待读」.
     * A running session is never unread (unread is only written at turn end), so the
     * priority order is mostly about defensive determinism.
     *
     * @param {object} [status] `uiSession.sessionStatus` entry
     * @param {boolean} [unread] our sidecar unread flag
     * @returns {'waiting'|'running'|'unread'|null}
     */
    function mapCardStateBadge(status, unread) {
      const kind = status?.pendingInteraction?.kind
      if (typeof kind === 'string' && WAITING_INTERACTION_KINDS.has(kind)) return 'waiting'
      if (status?.running === true) return 'running'
      if (unread === true) return 'unread'
      return null
    }

    /** Badge → i18n keys (label text and hover tooltip). */
    const MAP_BADGE_META = {
      waiting: { label: 'badgeWaiting', title: 'badgeWaitingAt' },
      running: { label: 'badgeRunning', title: 'badgeRunningAt' },
      unread: { label: 'badgeUnread', title: 'badgeUnreadAt' },
    }

    // ---------------------------------------------- smart native-list expansion
    //
    // Switching tree → native asks the native Workspace browser to open exactly the
    // groups that still need the user and to fold the rest (docs/usage.md#sidebar-tree
    // The decision is a pure function of four facts we already own:
    //   • workspace membership  — `workspaces.list.items[].sessionIds` (the native
    //     browser groups by the very same account),
    //   • run state / pending interaction — `uiSession.sessionStatus`,
    //   • unread — our sidecar unread model + native `completionUnread`,
    //   • archive set — `workspaces.list.archivedSessionIds`.
    // No extra RPC, no Host change: the native list keeps its own state.
    /**
     * Decide which native Workspace groups to expand when returning to the native list.
     *
     * A group is **active** when at least one of its visible (non-blank,
     * non-archived) sessions is running, waits for a pending interaction
     * (approval / plan review / question), or is unread. Every other group folds.
     * `keepCurrentWorkspaceId` opts the current workspace in even when idle.
     *
     * Pure: no React, no DOM, no I/O — unit tests call it through `__dsm_model`.
     *
     * @param {object} [input]
     * @param {Array<{workspaceId?:string, title?:string, sessionIds?:string[]}>} [input.workspaces]
     * @param {Record<string, object>} [input.sessionsById] session rows (`blank` is read)
     * @param {Map<string, object>} [input.statusSnapshot] `uiSession.sessionStatus` snapshot
     * @param {Iterable<string>} [input.unreadSessionIds] our sidecar unread ids
     * @param {Iterable<string>} [input.archivedSessionIds] registry archive set
     * @param {string} [input.keepCurrentWorkspaceId] workspace to keep open when idle
     * @returns {{groups:Array<{workspaceId:string,title:string,expanded:boolean,reason:string,running:number,waiting:number,unread:number}>, expandedWorkspaceIds:string[], activeWorkspaceIds:string[], collapsedWorkspaceIds:string[]}}
     */
    function computeSmartWorkspaceExpansion(input = {}) {
      const workspaces = Array.isArray(input?.workspaces) ? input.workspaces : []
      const sessionsById = input?.sessionsById && typeof input.sessionsById === 'object' ? input.sessionsById : {}
      const statusSnapshot = input?.statusSnapshot
      const statusAt =
        typeof statusSnapshot?.get === 'function'
          ? (id) => statusSnapshot.get(id)
          : () => undefined
      const toSet = (value) => {
        if (value instanceof Set) return value
        if (Array.isArray(value)) return new Set(value)
        if (value && typeof value[Symbol.iterator] === 'function') return new Set(value)
        return new Set()
      }
      const unreadIds = toSet(input?.unreadSessionIds)
      const archivedIds = toSet(input?.archivedSessionIds)
      const keepCurrent = typeof input?.keepCurrentWorkspaceId === 'string' ? input.keepCurrentWorkspaceId : undefined

      const groups = []
      const expandedWorkspaceIds = []
      const collapsedWorkspaceIds = []
      for (const workspace of workspaces) {
        const workspaceId = typeof workspace?.workspaceId === 'string' ? workspace.workspaceId : undefined
        if (workspaceId === undefined) continue
        const members = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []
        let running = 0
        let waiting = 0
        let unread = 0
        for (const sessionId of members) {
          if (typeof sessionId !== 'string') continue
          if (archivedIds.has(sessionId)) continue
          const row = sessionsById[sessionId]
          if (row?.blank === true) continue
          const status = statusAt(sessionId)
          if (status?.running === true) running += 1
          // Any pending interaction (approval / plan review / question) blocks the
          // agent until the user acts, so all three count as 「待回答」.
          const interaction = status?.pendingInteraction
          if (interaction !== undefined && interaction !== null) waiting += 1
          if (unreadIds.has(sessionId) || status?.completionUnread === true) unread += 1
        }
        let reason = 'idle'
        if (running > 0) reason = 'running'
        else if (waiting > 0) reason = 'waiting'
        else if (unread > 0) reason = 'unread'
        else if (keepCurrent !== undefined && workspaceId === keepCurrent) reason = 'current'
        const expanded = reason !== 'idle'
        groups.push({
          workspaceId,
          title: typeof workspace?.title === 'string' ? workspace.title : '',
          expanded,
          reason,
          running,
          waiting,
          unread,
        })
        if (expanded) expandedWorkspaceIds.push(workspaceId)
        else collapsedWorkspaceIds.push(workspaceId)
      }
      return {
        groups,
        expandedWorkspaceIds,
        collapsedWorkspaceIds,
        activeWorkspaceIds: groups.filter((group) => group.reason !== 'idle' && group.reason !== 'current').map((group) => group.workspaceId),
      }
    }

    /**
     * Native label key for one `uiSession.sessionStatus` entry.
     *
     * Native `StateDot` priority: `pendingInteraction` (approval / plan-review /
     * question → warning) > `running` (ongoing) > done (待读 = OUR sidecar unread) >
     * idle. Any other non-empty `kind` is still a pending interaction blocking the
     * agent, so it stays a warning (generic "waiting for answer" label).
     *
     * `completionUnread` deliberately does NOT drive the green dot: native only clears
     * it when the session is opened, while 「全部已读」only clears our sidecar reads —
     * OR-ing the two would leave a green dot after "mark all read" (design decision
     * 2026-10-27). It stays available via `__dsm_test.sessionStatus()` for diagnostics.
     *
     * @param {object} status `{running, pendingInteraction:{kind}, completionUnread}`
     * @param {{unread?: boolean}} [options] our sidecar unread (`unreadIds.has(id)`)
     * @returns {string} i18n key in `SESSION_STATUS_VISUALS`
     */
    function sessionStatusLabelKey(status, options = {}) {
      const kind = status?.pendingInteraction?.kind
      if (typeof kind === 'string' && kind !== '') {
        return SESSION_STATUS_WARNING_LABELS[kind] ?? 'statusWaitingAnswer'
      }
      if (status?.running === true) return 'statusOngoing'
      if (options?.unread === true) return 'statusDone'
      return 'statusIdle'
    }

    /**
     * Map a session status snapshot to the native `StateDot` visual (pure).
     *
     * @param {object} status `uiSession.sessionStatus` entry
     * @param {{unread?: boolean}} [options] sidecar unread flag (drives done/待读)
     * @returns {{state:'ongoing'|'warning'|'done'|'idle', labelKey:string, labelZh:string, labelEn:string}}
     */
    function sessionStatusVisual(status, options = {}) {
      const labelKey = sessionStatusLabelKey(status, options)
      const visual = SESSION_STATUS_VISUALS[labelKey]
      return { state: visual.state, labelKey, labelZh: visual.zh, labelEn: visual.en }
    }

    /**
     * Native 14px `StateDot` spinner markup, shared by the session status indicator
     * and the "generating" knowledge card (docs/usage.md#knowledge requires
     * the same status language as session cards).
     */
    function renderStatusSpinner(state) {
      return h(
        'svg',
        {
          className: 'dsm-status-spinner',
          'data-dsm-status': state,
          'data-state': state,
          width: 14,
          height: 14,
          viewBox: '0 0 24 24',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        h(
          'g',
          { className: 'dsm-status-motion' },
          h('circle', { className: 'dsm-status-track', cx: 12, cy: 12, r: 9.5 }),
          h('circle', { className: 'dsm-status-arc', cx: 12, cy: 12, r: 9.5 }),
        ),
      )
    }

    /**
     * Render decision for the tree/card `StatusIndicator` (pure, unit-testable):
     * ongoing is the 14px spinner, warning/done the 10px dot. Idle normally renders
     * NOTHING (native session-list behaviour — that is what the map cards keep), but
     * `options.idleDot === true` opts into the legacy neutral grey dot used by the
     * sidebar tree (field feedback: the tree looked empty without it).
     *
     * @returns {null | {state, labelKey, labelZh, labelEn, marker:'spinner'|'dot', idle?:boolean}}
     */
    function statusIndicatorOf(status, options = {}) {
      const visual = sessionStatusVisual(status, options)
      if (visual.state === 'idle') {
        return options?.idleDot === true ? { ...visual, marker: 'dot', idle: true } : null
      }
      return { ...visual, marker: visual.state === 'ongoing' ? 'spinner' : 'dot' }
    }

    /**
     * `StateDot` clone used by both the sidebar tree row and the map card head.
     * Returns a fixed 14×14 leading slot so the title never shifts when the state
     * changes. The visible marker carries `data-dsm-status` / `data-state`, while the
     * slot carries the accessible label (`title` + `aria-label`). An idle tree row opts
     * into the legacy 6px grey dot (`data-dsm-idle-dot`, no `data-dsm-status`: the
     * semantic status domain stays ongoing/warning/done); map cards keep idle hidden.
     *
     * @param {Function} t i18n translator
     * @param {object} status `uiSession.sessionStatus` entry
     * @param {{unread?: boolean, idleDot?: boolean}} [options]
     */
    function renderStatusIndicator(t, status, options = {}) {
      const info = statusIndicatorOf(status, options)
      if (!info) return h('span', { className: 'dsm-status-slot', 'aria-hidden': 'true' })
      if (info.idle === true) {
        // Legacy tree look: a neutral 6px grey dot centred in the same 14px slot.
        // Purely decorative (aria-hidden) and deliberately outside `data-dsm-status`.
        return h(
          'span',
          { className: 'dsm-status-slot', 'aria-hidden': 'true' },
          h('span', { className: 'dsm-status-dot is-idle', 'data-dsm-idle-dot': '', 'aria-hidden': 'true' }),
        )
      }
      const label = t(info.labelKey)
      const marker = info.marker === 'spinner' ? renderStatusSpinner(info.state) : h('span', {
              className: `dsm-status-dot is-${info.state}`,
              'data-dsm-status': info.state,
              'data-state': info.state,
              'aria-hidden': 'true',
            })
      return h('span', { className: 'dsm-status-slot', role: 'img', 'aria-label': label, title: label }, marker)
    }

    /**
     * Knowledge card state marker (spec §3): generating → native spinner (identical to
     * a running session), unread → native "done" green dot, read → empty 14px slot so
     * the title never shifts when the dot disappears.
     */
    function renderKnowledgeStateIndicator(t, state) {
      if (state === 'generating') {
        const label = t('generating')
        return h('span', { className: 'dsm-status-slot', role: 'img', 'aria-label': label, title: label }, renderStatusSpinner('ongoing'))
      }
      if (state === 'unread') {
        const label = t('knowledgeUnreadTitle')
        return h(
          'span',
          { className: 'dsm-status-slot', role: 'img', 'aria-label': label, title: label },
          h('span', {
            className: 'dsm-status-dot is-done',
            'data-dsm-status': 'done',
            'data-state': 'done',
            'data-dsm-knowledge-unread': '1',
            'aria-hidden': 'true',
          }),
        )
      }
      return h('span', { className: 'dsm-status-slot', 'aria-hidden': 'true' })
    }

    function currentSessionIdOf(sessions, ctx) {
      const byId = sessions?.byId ?? {}
      for (const row of Object.values(byId)) {
        if (row && (row.retainedBy?.mainView ?? 0) > 0) return row.id
      }
      try {
        const key = ctx?.get?.('uiSession')?.current?.getSnapshot?.()?.key
        if (typeof key === 'string') return key
      } catch {
        /* ignore */
      }
      return undefined
    }

    function resolveCurrentWorkspace(sessions, workspaces, ctx) {
      const byId = sessions?.byId ?? {}
      const currentId = currentSessionIdOf(sessions, ctx)
      const items = Array.isArray(workspaces?.items) ? workspaces.items : []
      let item
      if (currentId) item = items.find((candidate) => Array.isArray(candidate?.sessionIds) && candidate.sessionIds.includes(currentId))
      if (!item && currentId) {
        const row = byId[currentId]
        const cwd = normPath(row?.cwd)
        if (cwd) item = items.find((candidate) => normPath(candidate?.path) === cwd)
      }
      if (!item && items.length > 0) item = items[0]
      return { currentId, item }
    }

    function workspaceOfSession(sessions, workspaces, sessionId) {
      const row = sessions?.byId?.[sessionId]
      const items = Array.isArray(workspaces?.items) ? workspaces.items : []
      const direct = items.find((candidate) => Array.isArray(candidate?.sessionIds) && candidate.sessionIds.includes(sessionId))
      if (direct) return direct
      const cwd = normPath(row?.cwd)
      if (cwd) return items.find((candidate) => normPath(candidate?.path) === cwd)
      return undefined
    }

    /**
     * Resolve the workspace the full-screen map displays.
     *
     * The map follows the workspace of the current session by default. The toolbar
     * workspace switcher can pin another workspace for the map view only (the app's
     * current workspace and left tree stay untouched — switching the app workspace
     * would close the map panel). A pinned root is honoured only while that
     * workspace still exists; otherwise the map falls back to the active workspace.
     *
     * @param sessions - Client session-list snapshot.
     * @param workspaces - Client workspace-list snapshot.
     * @param ctx - Client context (used for the current-session fallback).
     * @param displayRoot - Explicit root chosen in the toolbar, or null/undefined.
     * @returns {{item: object|undefined, currentId: string|undefined, activeItem: object|undefined, pinned: boolean, displayRoot: string|null}}
     */
    function resolveDisplayWorkspace(sessions, workspaces, ctx, displayRoot) {
      const active = resolveCurrentWorkspace(sessions, workspaces, ctx)
      const items = Array.isArray(workspaces?.items) ? workspaces.items : []
      const wanted = typeof displayRoot === 'string' && displayRoot.trim() !== '' ? normPath(displayRoot) : ''
      const picked = wanted ? items.find((candidate) => typeof candidate?.path === 'string' && normPath(candidate.path) === wanted) : undefined
      const item = picked ?? active.item
      const activePath = active.item?.path ? normPath(active.item.path) : ''
      return {
        item,
        currentId: active.currentId,
        activeItem: active.item,
        pinned: Boolean(picked && (!activePath || normPath(picked.path) !== activePath)),
        displayRoot: item?.path ?? null,
      }
    }

    // ---------------------------------------------------------------- 3. mention codec
    function utf8Binary(text) {
      const value = String(text ?? '')
      if (typeof TextEncoder === 'function') {
        const bytes = new TextEncoder().encode(value)
        let binary = ''
        for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i])
        return binary
      }
      // eslint-disable-next-line no-undef
      return typeof unescape === 'function' ? unescape(encodeURIComponent(value)) : value
    }

    function binaryUtf8(binary) {
      if (typeof TextDecoder === 'function') {
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
        return new TextDecoder().decode(bytes)
      }
      // eslint-disable-next-line no-undef
      return typeof escape === 'function' ? decodeURIComponent(escape(binary)) : binary
    }

    function toBase64Url(text) {
      const binary = utf8Binary(text)
      let base64
      if (typeof btoa === 'function') base64 = btoa(binary)
      else if (typeof Buffer !== 'undefined') base64 = Buffer.from(binary, 'binary').toString('base64')
      else throw new Error('no base64 encoder available')
      return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '')
    }

    function fromBase64Url(text) {
      const normalized = String(text ?? '').replace(/-/g, '+').replace(/_/g, '/')
      const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
      let binary
      if (typeof atob === 'function') binary = atob(padded)
      else if (typeof Buffer !== 'undefined') binary = Buffer.from(padded, 'base64').toString('binary')
      else throw new Error('no base64 decoder available')
      return binaryUtf8(binary)
    }

    function sanitizeSessionLabel(label, fallback) {
      let value = String(label ?? '').replace(/[\]\n\r]/g, ' ').trim()
      if (value === '') value = String(fallback ?? 'session')
      return value
    }

    /**
     * Native `dsh-session:` URI codec.
     *
     * The canonical wire format is `base64url(JSON.stringify(sessionId))` — the
     * JSON quotes are part of the encoding (native `parseSessionReferenceText`
     * decodes with `JSON.parse` and rejects bare ids). See
     * `_evidence/packages/dsh-session-reference/lib/types/uri.js:11-38`.
     */
    function encodeSessionReferenceUri(sessionId) {
      return toBase64Url(JSON.stringify(String(sessionId ?? '')))
    }

    /** Decode a canonical `dsh-session:` URI; returns undefined when invalid. */
    function decodeSessionReferenceUri(uri) {
      try {
        const parsed = JSON.parse(fromBase64Url(String(uri ?? '')))
        return typeof parsed === 'string' && parsed !== '' ? parsed : undefined
      } catch {
        return undefined
      }
    }

    /** Canonical native session mention: `@[label](dsh-session:<base64url(JSON.stringify(id))>)`. */
    function sessionMention(label, sessionId) {
      const safeLabel = sanitizeSessionLabel(label, sessionId)
      return `@[${safeLabel}](${SESSION_URI_PREFIX}${encodeSessionReferenceUri(sessionId)})`
    }

    /** Knowledge mention: `@<relative path>` and `@"<relative path>"` when it has spaces/quotes. */
    function knowledgeMention(relativePath) {
      const path = String(relativePath ?? '').replace(/\\/g, '/').replace(/^\.\//, '')
      if (path === '') return '@'
      if (/[\s"]/u.test(path)) return `@"${path.replace(/"/g, '')}"`
      return `@${path}`
    }

    function parseMentions(text) {
      const source = String(text ?? '')
      const found = []
      const sessionRe = /@\[([^\]\n]*)\]\(dsh-session:([A-Za-z0-9_-]+)\)/g
      let match
      while ((match = sessionRe.exec(source)) !== null) {
        // canonical: base64url(JSON string); tolerate legacy plain-id tokens so
        // old copied mentions keep parsing after the encoder fix
        let id = decodeSessionReferenceUri(match[2])
        if (id === undefined) {
          try {
            id = fromBase64Url(match[2])
          } catch {
            id = undefined
          }
        }
        if (id === undefined) continue
        found.push({ kind: 'session', label: match[1], id, raw: match[0], start: match.index, end: match.index + match[0].length })
      }
      const fileRe = /(^|[\s(])@(?:"([^"\n]+)"|([^\s"@]+))/g
      while ((match = fileRe.exec(source)) !== null) {
        const start = match.index + match[1].length
        const quoted = match[2] !== undefined
        const path = quoted ? match[2] : match[3]
        if (!path || path.startsWith('[')) continue
        if (found.some((entry) => start >= entry.start && start < entry.end)) continue
        const rawLength = quoted ? path.length + 3 : path.length + 1
        found.push({ kind: 'knowledge', path, raw: source.slice(start, start + rawLength), start, end: start + rawLength })
      }
      found.sort((a, b) => a.start - b.start)
      return found
    }

    function relativeKnowledgePath(workspaceRoot, node) {
      const raw = String(node?.path ?? '').replace(/\\/g, '/')
      const root = String(workspaceRoot ?? '').replace(/\\/g, '/').replace(/\/+$/u, '')
      if (raw === '') return ''
      if (root && raw.toLowerCase().startsWith(root.toLowerCase() + '/')) return raw.slice(root.length + 1)
      return raw.replace(/^\/+/, '')
    }

    // ---------------------------------------------------------------- 3b. knowledge UX v2 (pure)
    // Client-side state for docs/usage.md#knowledge§4. Everything in this
    // section is pure and unit-tested through `window.__dsm_model`; the reactive
    // stores / DOM integration live in §7c / §9-13.

    /** Placeholder knowledge node key/id for an in-flight generation draft. */
    function pendingKnowledgeKey(draftId) {
      return `${PENDING_KNOWLEDGE_PREFIX}${String(draftId ?? '')}`
    }

    function isPendingKnowledgeId(id) {
      return typeof id === 'string' && id.startsWith(PENDING_KNOWLEDGE_PREFIX)
    }

    /**
     * Graph node for an in-flight knowledge generation (client memory only, never
     * persisted). Shape frozen by spec §3; it participates in the tidy layout as a
     * child of its source node, so the placeholder appears right of the source card
     * the moment the dialog closes.
     */
    function pendingKnowledgeNode(pending, options = {}) {
      const draftId = String(pending?.draftId ?? '')
      if (draftId === '') return undefined
      const key = pendingKnowledgeKey(draftId)
      const title = String(pending?.title ?? '').trim() || options.titleFallback || '…'
      const createdAt = Number.isFinite(pending?.createdAt) ? pending.createdAt : 0
      const sourceKind = pending?.sourceKind === 'knowledge' ? 'knowledge' : 'session'
      const sourceId =
        typeof pending?.sourceId === 'string' && pending.sourceId !== ''
          ? pending.sourceId
          : typeof pending?.sourceSessionId === 'string'
            ? pending.sourceSessionId
            : undefined
      return {
        key,
        kind: 'knowledge',
        id: key,
        draftId,
        title,
        pending: true,
        running: true,
        sourceKind,
        sourceId,
        sourceSessionId: sourceKind === 'session' ? sourceId : undefined,
        sourceTitle: pending?.sourceTitle,
        createdAt,
        updatedAt: createdAt,
        archived: false,
        tags: [],
      }
    }

    /** Source node key of a pending knowledge node (`session:<id>` / `knowledge:<id>`). */
    function pendingKnowledgeSourceKey(pending) {
      const sourceId =
        typeof pending?.sourceId === 'string' && pending.sourceId !== ''
          ? pending.sourceId
          : typeof pending?.sourceSessionId === 'string'
            ? pending.sourceSessionId
            : undefined
      if (sourceId === undefined || sourceId === '') return undefined
      return pending?.sourceKind === 'knowledge' ? `knowledge:${sourceId}` : `session:${sourceId}`
    }

    /** Map-card state (`data-dsm-state`): `generating` | `unread` | `read`. */
    function knowledgeCardState(node, unreadIds) {
      if (node?.pending === true) return 'generating'
      const ids = unreadIds instanceof Set ? unreadIds : Array.isArray(unreadIds) ? new Set(unreadIds) : new Set()
      return node !== undefined && node !== null && typeof node.id === 'string' && ids.has(node.id) ? 'unread' : 'read'
    }

    /** Host `map.load/delta` `knowledgeLinks`: normalized, self-links dropped, deduped. */
    function normalizeKnowledgeLinks(value) {
      const out = []
      const seen = new Set()
      for (const entry of Array.isArray(value) ? value : []) {
        if (!entry || typeof entry !== 'object') continue
        const fromId = typeof entry.fromId === 'string' ? entry.fromId.trim() : ''
        const toId = typeof entry.toId === 'string' ? entry.toId.trim() : ''
        if (fromId === '' || toId === '' || fromId === toId) continue
        const key = `${fromId}->${toId}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push({ fromId, toId })
      }
      return out
    }

    // ---- knowledge unread (localStorage `dsh-session-map.knowledgeUnread.<workspaceKey>`)

    function knowledgeUnreadStorageKey(workspaceKey) {
      const key = typeof workspaceKey === 'string' ? workspaceKey.trim() : ''
      return `${LS_KNOWLEDGE_UNREAD_PREFIX}${key === '' ? 'default' : key}`
    }

    /** `{knowledgeId: timestamp}` — malformed entries are dropped, never throws. */
    function normalizeKnowledgeUnread(value) {
      const out = {}
      if (!value || typeof value !== 'object' || Array.isArray(value)) return out
      for (const [id, raw] of Object.entries(value)) {
        if (typeof id !== 'string' || id === '') continue
        const at = readTimestampOf(raw)
        if (at > 0) out[id] = at
      }
      return out
    }

    /** Store snapshot shape consumed by the map: `{ids, count, byId}`. */
    function knowledgeUnreadEntries(value) {
      const byId = normalizeKnowledgeUnread(value)
      const ids = Object.keys(byId).sort()
      return { ids, count: ids.length, byId }
    }

    /** Immutable write: returns a NEW `{id: at}` map. */
    function setKnowledgeUnread(value, id, at) {
      const next = { ...normalizeKnowledgeUnread(value) }
      if (typeof id !== 'string' || id === '') return next
      next[id] = readTimestampOf(at) || Date.now()
      return next
    }

    /** Immutable delete: returns a NEW `{id: at}` map without `id`. */
    function clearKnowledgeUnread(value, id) {
      const next = { ...normalizeKnowledgeUnread(value) }
      if (typeof id === 'string') delete next[id]
      return next
    }

    // ---- native document integration (addresses + chat-link resolution)

    /** `.md` check for chat links, resource addresses and document-action paths. */
    function isMarkdownPath(path) {
      return /\.md$/iu.test(String(path ?? '').replace(/[?#].*$/u, '').trim())
    }

    /**
     * Encode one workspace-relative path for a native `dsh-resource://` address.
     * Each segment goes through `encodeURIComponent`, but `:` stays literal (the
     * native file-resource parser treats it as a path character — spec §5).
     */
    function encodeNativeResourcePath(relativePath) {
      const normalized = String(relativePath ?? '').replace(/\\/g, '/').replace(/^\.\//, '')
      return normalized
        .split('/')
        .filter((segment) => segment !== '' && segment !== '.')
        .map((segment) => encodeURIComponent(segment).replace(/%3A/gi, ':'))
        .join('/')
    }

    /** `dsh-resource://file/session/<sessionId>/<encoded workspace-relative path>`. */
    function nativeFileResourceAddress(sessionId, relativePath) {
      const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
      const encoded = encodeNativeResourcePath(relativePath)
      if (sid === '' || encoded === '') return ''
      return `${NATIVE_RESOURCE_SESSION_PREFIX}${encodeURIComponent(sid).replace(/%2F/gi, '')}/${encoded}`
    }

    /** Strip query/hash, drop a URI scheme prefix and decode each path segment. */
    function decodeResourcePath(raw) {
      let text = String(raw ?? '').trim()
      if (text === '') return ''
      text = text.replace(/[?#].*$/u, '')
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(text)) text = text.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*\//u, '')
      text = text
        .split('/')
        .map((segment) => {
          try {
            return decodeURIComponent(segment)
          } catch {
            return segment
          }
        })
        .join('/')
      return text.replace(/\\/g, '/').replace(/^\/+/, '')
    }

    const NATIVE_RESOURCE_SESSION_RE = /^dsh-resource:\/\/file\/session\/([^/]+)\/(.+)$/iu

    /** Parse one native resource URI (`dsh-resource://…`) into `{path, sessionId?}`. */
    function resolveResourceUri(uri) {
      const text = String(uri ?? '').trim()
      if (text === '') return undefined
      const match = NATIVE_RESOURCE_SESSION_RE.exec(text)
      if (match) {
        let sessionId = match[1]
        try {
          sessionId = decodeURIComponent(sessionId)
        } catch {
          /* keep the raw id */
        }
        const path = decodeResourcePath(match[2])
        return path === '' ? undefined : { path, sessionId }
      }
      if (/^dsh-resource:\/\//iu.test(text)) {
        // unknown authority/kind: salvage the path when possible (defensive, never throws)
        const path = decodeResourcePath(text)
        return path === '' ? undefined : { path }
      }
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(text)) return undefined // http(s) & friends
      // plain workspace-relative / absolute path carried by a link
      if (/\.md(?:[?#]|$)/iu.test(text) || /^[a-zA-Z]:[\\/]/u.test(text) || text.includes('/') || text.includes('\\')) {
        const path = decodeResourcePath(text)
        return path === '' ? undefined : { path }
      }
      return undefined
    }

    /**
     * Resolve a native chat link under the pointer into `{path, sessionId?}`
     * (recipe: docs/usage.md#knowledge).
     *
     * The real 0.2.1 native DOM renders assistant Markdown file links as
     * `<button type="button" class="_fileMention_… _fileLink_…" title="D:/…/x.md">`
     * — NO href and NO data-* — so the primary branch reads `button[title]` inside
     * `[data-chat-flow]` (tool rows excluded) and takes the session id from the
     * `[data-conversation-session]` ancestor. The documented address / data-* / anchor
     * carriers stay as a compatibility fallback (and for unit tests / future builds).
     *
     * @param {Element|object|null} target `event.target`
     * @returns {{path:string, sessionId?:string}|undefined}
     */
    function resolveNativeFileLink(target) {
      if (!target || typeof target !== 'object') return undefined
      const read = (element, name) => {
        try {
          if (typeof element.getAttribute === 'function') {
            const value = element.getAttribute(name)
            return typeof value === 'string' && value !== '' ? value : undefined
          }
          const attrs = element.attributes
          if (attrs && typeof attrs === 'object' && !Array.isArray(attrs)) {
            const raw = attrs[name]?.value ?? attrs[name]
            return typeof raw === 'string' && raw !== '' ? raw : undefined
          }
        } catch {
          /* ignore host objects */
        }
        return undefined
      }
      const hasAttribute = (element, name) => {
        try {
          if (typeof element.hasAttribute === 'function') return element.hasAttribute(name)
          if (typeof element.getAttribute === 'function') return element.getAttribute(name) !== null
          const attrs = element.attributes
          return Boolean(attrs && typeof attrs === 'object' && name in attrs)
        } catch {
          return false
        }
      }
      const sessionOf = (element) =>
        read(element, 'data-session-id') ??
        read(element, 'data-dsh-session-id') ??
        read(element, 'data-resource-session-id') ??
        read(element, 'data-session')
      const pathOf = (element) =>
        read(element, 'data-file-path') ??
        read(element, 'data-dsh-path') ??
        read(element, 'data-workspace-path') ??
        read(element, 'data-resource-path') ??
        read(element, 'data-path')
      const uriOf = (element) =>
        read(element, 'data-resource-uri') ??
        read(element, 'data-dsh-resource') ??
        read(element, 'data-href') ??
        read(element, 'href')
      const classOf = (element) => read(element, 'class') ?? ''
      const titleOf = (element) => read(element, 'title')
      const tagOf = (element) => {
        const tag = read(element, 'tagName') ?? element.tagName
        return typeof tag === 'string' ? tag.toUpperCase() : ''
      }
      const looksLikePath = (value) => /[\\/]/u.test(value) || /^[a-zA-Z]:/u.test(value) || /\.md(?:[?#]|$)/iu.test(value)
      const textOf = (element) => {
        try {
          return typeof element.innerText === 'string' ? element.innerText : ''
        } catch {
          return ''
        }
      }
      // Walk up once: pointer targets can be nested svg/span nodes inside the button.
      const chain = []
      for (let cursor = target; cursor && chain.length < 10; cursor = cursor.parentElement ?? cursor.parentNode) chain.push(cursor)
      const inChatFlow = chain.some((element) => hasAttribute(element, 'data-chat-flow'))
      const inToolCall = chain.some((element) => hasAttribute(element, 'data-chat-call-id'))
      const carrier = chain.find((element) => read(element, 'data-conversation-session') !== undefined)
      const chatSessionId = carrier ? read(carrier, 'data-conversation-session') : undefined
      /** Title → path: drop `#Lxx`/query, reject real URL schemes (keep `C:`/`D:` drives). */
      const titlePathOf = (rawTitle) => {
        const text = String(rawTitle ?? '').trim()
        if (text === '') return undefined
        if (/^[a-z][a-z0-9+.-]*:/iu.test(text) && !/^[a-zA-Z]:[\\/]/u.test(text)) return undefined
        const path = decodeResourcePath(text)
        return path !== '' ? path : undefined
      }

      // 1) native chat markdown link: button[title="<path>.md"] inside the chat body,
      //    excluding tool-call rows (their path chips are not "file links", §3.1③).
      if (inChatFlow && !inToolCall) {
        for (const element of chain) {
          if (tagOf(element) !== 'BUTTON') continue
          const path = titlePathOf(titleOf(element))
          if (path === undefined || !isMarkdownPath(path)) continue
          return { path, ...(chatSessionId ? { sessionId: chatSessionId } : {}) }
        }
      }

      // 2) compatibility carriers: resource address, data-* path, file-link class,
      //    generic `[title]` path (older builds / other surfaces / unit tests).
      for (const element of chain) {
        const uri = uriOf(element)
        if (uri !== undefined) {
          const resolved = resolveResourceUri(uri)
          if (resolved) return resolved
        }
        const rawPath = pathOf(element)
        if (rawPath !== undefined) {
          const path = decodeResourcePath(rawPath)
          if (path !== '') {
            const sessionId = sessionOf(element)
            return { path, ...(sessionId ? { sessionId } : {}) }
          }
        }
        if (/_fileLink_|_fileMention_|file-link|file-mention/u.test(classOf(element))) {
          const path = titlePathOf(titleOf(element))
          if (path !== undefined) return { path }
          const text = textOf(element).trim()
          if (text !== '' && looksLikePath(text) && isMarkdownPath(text)) {
            const textPath = decodeResourcePath(text)
            if (textPath !== '') return { path: textPath }
          }
        }
        const path = titlePathOf(titleOf(element))
        if (path !== undefined && isMarkdownPath(path)) return { path }
      }
      return undefined
    }

    /** Resolve a workspace-relative path against the workspace root (absolute paths passed through). */
    function toWorkspaceAbsolutePath(workspaceRoot, path) {
      const raw = String(path ?? '').replace(/\\/g, '/').trim()
      if (raw === '') return ''
      // Windows drive / UNC / POSIX absolute paths are already absolute.
      if (/^[a-zA-Z]:\//u.test(raw) || raw.startsWith('//') || raw.startsWith('/')) return raw
      const root = String(workspaceRoot ?? '').replace(/\\/g, '/').replace(/\/+$/u, '')
      if (root === '') return raw
      return `${root}/${raw.replace(/^(?:\.\/)+/, '')}`
    }

    /** Is `absolutePath` a file inside `<workspaceRoot>/<knowledgeDir>/`? */
    function isUnderKnowledgeDir(absolutePath, workspaceRoot, knowledgeDir) {
      const path = normPath(absolutePath)
      const root = normPath(workspaceRoot)
      const dir = normPath(knowledgeDir) || normPath(DEFAULT_KNOWLEDGE_DIR)
      if (path === '' || root === '') return false
      return path.startsWith(`${root}/${dir}/`)
    }

    // ---- canvas right-click → add existing knowledge --------------------------
    // Pure half of docs/usage.md#bring-in-existing-markdown (§1 interaction, §3 notes):
    // world anchor from the click point, card placement, the `allowExternal` rule and
    // the single-item canvas menu. Unit-tested through `window.__dsm_model`.

    /** Windows drive / UNC / POSIX-rooted path? (A workspace-relative path is false.) */
    function isAbsoluteFilePath(value) {
      const raw = String(value ?? '').replace(/\\/g, '/').trim()
      if (raw === '') return false
      if (/^[a-zA-Z]:\//u.test(raw)) return true
      if (raw.startsWith('//')) return true
      return raw.startsWith('/')
    }

    /**
     * `allowExternal` rule (§2.2): only an ABSOLUTE path that resolves OUTSIDE the
     * workspace needs the Host switch; a workspace-relative path is always resolved
     * inside the workspace, so the flag is never sent for it. Comparison is
     * separator- and case-insensitive (Windows drive letters), which is exactly what
     * `normPath` provides.
     */
    function isExternalKnowledgePath(path, workspaceRoot) {
      const raw = String(path ?? '').replace(/\\/g, '/').trim()
      if (raw === '' || !isAbsoluteFilePath(raw)) return false
      const root = normPath(workspaceRoot)
      if (root === '') return true
      const target = normPath(raw)
      return target !== root && !target.startsWith(`${root}/`)
    }

    /**
     * Right-click → world anchor (§3): the click point mapped through the canvas
     * pan/zoom, plus the original screen coordinates (the menu opens there and the
     * zoom promotion keeps that point pinned).
     * @param {{clientX?:number, clientY?:number, rect?:object, view?:object}} options
     * @returns {{clientX:number, clientY:number, worldX:number, worldY:number}}
     */
    function canvasAnchorOf(options = {}) {
      const rect = options.rect ?? {}
      const view = options.view ?? {}
      const zoom = Number.isFinite(view.zoom) && view.zoom > 0 ? view.zoom : 1
      const clientX = Number.isFinite(options.clientX) ? options.clientX : 0
      const clientY = Number.isFinite(options.clientY) ? options.clientY : 0
      const left = Number.isFinite(rect.left) ? rect.left : 0
      const top = Number.isFinite(rect.top) ? rect.top : 0
      const viewX = Number.isFinite(view.x) ? view.x : 0
      const viewY = Number.isFinite(view.y) ? view.y : 0
      return {
        clientX,
        clientY,
        worldX: (clientX - left - viewX) / zoom,
        worldY: (clientY - top - viewY) / zoom,
      }
    }

    /**
     * Top-left card position that centres the card on the anchor (§1.4:
     * `x = worldX - CARD_W/2`, `y = worldY - CARD_H/2`, rounded).
     */
    function knowledgePlacementOf(anchor, cardW = CARD_W, cardH = CARD_H) {
      const worldX = Number.isFinite(anchor?.worldX) ? anchor.worldX : 0
      const worldY = Number.isFinite(anchor?.worldY) ? anchor.worldY : 0
      return { x: Math.round(worldX - cardW / 2), y: Math.round(worldY - cardH / 2) }
    }

    /**
     * Which cards may be re-parented by dragging.
     *
     *  - **Knowledge cards always**: a knowledge entry is a document; its map parent is
     *    view organization, so the user can hang it under any session/knowledge card
     *    (a manual parent wins over the frontmatter `source` edge in `buildGraph`).
     *  - **Sessions**: only parentless ones (native forks and subagents keep their real
     *    lineage) or ones the user already attached by hand.
     *  - The workspace root card never moves.
     */
    function isCardAttachable(node = {}, options = {}) {
      if (!node || node.kind === 'root') return false
      if (node.kind === 'knowledge') return true
      return options.nativeParent === ROOT_KEY || options.hasManualParent === true
    }

    /**
     * Nearest visible card to a world point (for the automatic parent of a freshly
     * added knowledge card). The workspace root, in-flight placeholders and `exclude`
     * keys never win; a node without a laid-out position is ignored.
     *
     * @param {{nodes?: Array<object>, positions?: object, point?: {x:number,y:number},
     *          exclude?: string[], cardW?: number, cardH?: number}} options
     * @returns {string|null} node key
     */
    function nearestNodeKey(options = {}) {
      const nodes = Array.isArray(options.nodes) ? options.nodes : []
      const positions = options.positions && typeof options.positions === 'object' ? options.positions : {}
      const point = options.point ?? {}
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return null
      const exclude = new Set(Array.isArray(options.exclude) ? options.exclude : [])
      const cardW = Number.isFinite(options.cardW) ? options.cardW : CARD_W
      const cardH = Number.isFinite(options.cardH) ? options.cardH : CARD_H
      let best = null
      for (const node of nodes) {
        if (!node || typeof node.key !== 'string' || node.key === '') continue
        if (node.key === ROOT_KEY || node.pending === true) continue
        if (exclude.has(node.key)) continue
        const pos = positions[node.key]
        if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) continue
        const dx = pos.x + cardW / 2 - point.x
        const dy = pos.y + cardH / 2 - point.y
        const distance = dx * dx + dy * dy
        if (best === null || distance < best.distance) best = { key: node.key, distance }
      }
      return best === null ? null : best.key
    }

    /**
     * Automatic parent for a knowledge card dropped on the canvas: the nearest card
     * (never the workspace root, never a placeholder, never the card itself), with its
     * title for the toast. `null` when the map has no other card.
     *
     * @param {{nodes?: Array<object>, positions?: object,
     *          anchor?: {worldX:number, worldY:number}, exclude?: string[]}} options
     * @returns {{key:string, title:string}|null}
     */
    function knowledgeAutoParent(options = {}) {
      const nodes = Array.isArray(options.nodes) ? options.nodes : []
      const anchor = options.anchor ?? {}
      const key = nearestNodeKey({
        nodes,
        positions: options.positions ?? {},
        point: { x: anchor.worldX, y: anchor.worldY },
        exclude: options.exclude,
        cardW: options.cardW,
        cardH: options.cardH,
      })
      if (key === null) return null
      const node = nodes.find((candidate) => candidate && candidate.key === key)
      return { key, title: typeof node?.title === 'string' && node.title !== '' ? node.title : key }
    }

    /**
     * Below card mode the new card would only be a dot: zoom to `target` (0.95) while
     * keeping the anchor point at the same screen position (§1.4). Returns `null` when
     * the current zoom already shows cards (view untouched).
     * @param {{x:number,y:number,zoom:number}} view
     * @param {{px:number,py:number}} point canvas-local screen point
     */
    function promoteZoomAtAnchor(view, point, options = {}) {
      const zoomNow = Number.isFinite(view?.zoom) && view.zoom > 0 ? view.zoom : 0
      const threshold = Number.isFinite(options.threshold) ? options.threshold : OVERVIEW_ZOOM
      if (zoomNow > 0 && zoomNow >= threshold) return null
      const target = clamp(Number.isFinite(options.target) ? options.target : 0.95, MIN_ZOOM, MAX_ZOOM)
      const base = {
        x: Number.isFinite(view?.x) ? view.x : 0,
        y: Number.isFinite(view?.y) ? view.y : 0,
        zoom: zoomNow > 0 ? zoomNow : 1,
      }
      const px = Number.isFinite(point?.px) ? point.px : 0
      const py = Number.isFinite(point?.py) ? point.py : 0
      const wx = (px - base.x) / base.zoom
      const wy = (py - base.y) / base.zoom
      return { x: px - wx * target, y: py - wy * target, zoom: target }
    }

    // ---- explorer-style browsing (docs §1/§3, v2) ------------------------------
    // The picker browses the WHOLE machine through `fs.browse`: drive list → folders →
    // `.md` file. The path helpers below are pure (unit-tested through
    // `window.__dsm_model`), the controller at the end owns the request/state machine.

    /** Split an absolute path into segments (`C:\Users\x` → `['C:','Users','x']`, `/a/b` → `['a','b']`). */
    function browsePathParts(pathValue) {
      const raw = String(pathValue ?? '').trim().replace(/\\/g, '/')
      if (raw === '' || raw === '/') return []
      return raw.split('/').filter((part) => part !== '')
    }

    /** Rebuild a path from segments, keeping the drive/root form (`C:\`, `/a`). */
    function browseJoinParts(parts, sep) {
      const list = Array.isArray(parts) ? parts : []
      if (list.length === 0) return ''
      if (/^[a-zA-Z]:$/u.test(list[0])) {
        return list.length === 1 ? `${list[0]}${sep}` : `${list[0]}${sep}${list.slice(1).join(sep)}`
      }
      return `${sep}${list.join(sep)}`
    }

    /**
     * Breadcrumbs of the explorer location bar (§1): 「此电脑」 first (`path:null` → the
     * drive list), then one crumb per segment carrying its absolute path.
     * `C:\Users\x` → `[此电脑, C:\, C:\Users, C:\Users\x]`; `/a/b` → `[此电脑, /, /a, /a/b]`.
     * `rootLabel` lets the dialog localize the first crumb (tests use the default).
     * @returns {Array<{label:string, path:string|null}>}
     */
    function browseCrumbs(pathValue, options = {}) {
      const rootLabel =
        typeof options.rootLabel === 'string' && options.rootLabel !== '' ? options.rootLabel : '此电脑'
      const crumbs = [{ label: rootLabel, path: null }]
      const raw = String(pathValue ?? '').trim()
      if (raw === '') return crumbs
      const sep = raw.includes('\\') ? '\\' : '/'
      const parts = browsePathParts(raw)
      if (parts.length === 0) {
        crumbs.push({ label: '/', path: '/' })
        return crumbs
      }
      if (!/^[a-zA-Z]:$/u.test(parts[0])) crumbs.push({ label: '/', path: '/' })
      for (let index = 1; index <= parts.length; index += 1) {
        crumbs.push({ label: parts[index - 1], path: browseJoinParts(parts.slice(0, index), sep) })
      }
      return crumbs
    }

    /** Parent directory of an absolute path (`C:\Users` → `C:\`, `C:\` → null, `/a/b` → `/a`). */
    function parentBrowsePath(pathValue) {
      const raw = String(pathValue ?? '').trim()
      if (raw === '') return null
      const sep = raw.includes('\\') ? '\\' : '/'
      const parts = browsePathParts(raw)
      if (parts.length === 0) return null
      if (parts.length === 1) return /^[a-zA-Z]:$/u.test(parts[0]) ? null : '/'
      return browseJoinParts(parts.slice(0, -1), sep)
    }

    /** Join a listing entry onto its directory without doubling the separator (`C:\` + `x` → `C:\x`). */
    function joinBrowsePath(dir, name) {
      const base = String(dir ?? '').trim()
      const child = String(name ?? '').trim()
      if (child === '') return base
      if (base === '') return child
      const sep = base.includes('\\') ? '\\' : '/'
      const trimmed = base.replace(/[\\/]+$/u, '')
      if (trimmed === '') return `${sep}${child}`
      return `${trimmed}${sep}${child}`
    }

    /** Only Markdown is offered to the picker (`.md`, case-insensitive; `.markdown` is NOT). */
    function isMarkdownName(name) {
      return /\.md$/iu.test(String(name ?? '').trim())
    }

    /** Directories first, then files; each group by name (case-insensitive) and stable. */
    function sortBrowseEntries(entries) {
      const list = Array.isArray(entries) ? entries : []
      return list
        .map((entry, index) => ({ entry, index }))
        .sort((left, right) => {
          const leftDir = left.entry?.kind === 'dir' ? 0 : 1
          const rightDir = right.entry?.kind === 'dir' ? 0 : 1
          if (leftDir !== rightDir) return leftDir - rightDir
          const leftName = String(left.entry?.name ?? '').toLowerCase()
          const rightName = String(right.entry?.name ?? '').toLowerCase()
          if (leftName < rightName) return -1
          if (leftName > rightName) return 1
          return left.index - right.index
        })
        .map((item) => item.entry)
    }

    /** Compact file size for the listing (`999 B` / `1.5 KB` / `2 MB`); `''` when unknown. */
    function formatBrowseSize(bytes) {
      const value = Number(bytes)
      if (!Number.isFinite(value) || value < 0) return ''
      const round = (number) => {
        const rounded = Math.round(number * 10) / 10
        return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
      }
      if (value < 1024) return `${Math.round(value)} B`
      const kb = value / 1024
      if (kb < 1024) return `${round(kb)} KB`
      return `${round(kb / 1024)} MB`
    }

    /**
     * Normalize an `fs.browse` payload (§2.1) into what the picker renders; unknown
     * shapes degrade to the roots mode instead of throwing.
     * @returns {{mode:'roots'|'dir', path:string, parent:string|null, roots:Array, shortcuts:Array, entries:Array, truncated:boolean, scanned:number}}
     */
    function normalizeBrowsePayload(value) {
      const mode = value?.mode === 'dir' ? 'dir' : 'roots'
      const roots = (Array.isArray(value?.roots) ? value.roots : [])
        .filter((root) => root && typeof root.path === 'string' && root.path !== '')
        .map((root) => ({ name: typeof root.name === 'string' && root.name !== '' ? root.name : root.path, path: root.path }))
      const shortcuts = (Array.isArray(value?.shortcuts) ? value.shortcuts : [])
        .filter((shortcut) => shortcut && typeof shortcut.path === 'string' && shortcut.path !== '')
        .map((shortcut) => ({
          id: typeof shortcut.id === 'string' ? shortcut.id : '',
          label: typeof shortcut.label === 'string' && shortcut.label !== '' ? shortcut.label : String(shortcut.id ?? ''),
          path: shortcut.path,
        }))
      const entries = (Array.isArray(value?.entries) ? value.entries : [])
        .filter(
          (entry) =>
            entry && typeof entry.path === 'string' && entry.path !== '' && (entry.kind === 'dir' || entry.kind === 'file'),
        )
        .map((entry) => ({
          kind: entry.kind,
          name: typeof entry.name === 'string' && entry.name !== '' ? entry.name : entry.path,
          path: entry.path,
          ...(Number.isFinite(entry.size) ? { size: entry.size } : {}),
          ...(Number.isFinite(entry.mtimeMs) ? { mtimeMs: entry.mtimeMs } : {}),
        }))
      return {
        mode,
        path: mode === 'dir' && typeof value?.path === 'string' ? value.path : '',
        parent: typeof value?.parent === 'string' ? value.parent : null,
        roots,
        shortcuts,
        entries,
        truncated: value?.truncated === true,
        scanned: Number.isFinite(value?.scanned) ? value.scanned : 0,
      }
    }

    /** Error copy for a failed listing: a permission problem gets its own wording (§1). */
    function browseErrorText(error, t) {
      const code = typeof error?.code === 'string' ? error.code : ''
      if (code === 'E_FORBIDDEN' || code === 'EACCES' || code === 'EPERM') {
        return t('browseForbidden', { message: errorTextOf(error, t) })
      }
      return t('browseLoadFailed', { message: errorTextOf(error, t) })
    }

    /** Fresh browsing session state (no directory, no listing). */
    function emptyBrowseState() {
      return {
        open: false,
        dialogId: null,
        workspaceRoot: '',
        mode: 'roots',
        path: '',
        parent: null,
        roots: [],
        shortcuts: [],
        entries: [],
        selected: null,
        loading: false,
        error: null,
        truncated: false,
        scanned: 0,
      }
    }

    /**
     * Store-backed explorer controller for the picker (docs §1/§3).
     *
     * Lives outside React so the dialog stays a pure view and the acceptance hooks
     * (`ui.browseState` / `ui.browseGo`) can drive a real browsing session. Requests
     * carry a sequence number: a slow answer for an older directory can never overwrite
     * a newer one, and `close()` invalidates everything still in flight (the dialog's
     * "unmounted → no setState" guarantee).
     *
     * @param {{fetchBrowse?:Function, storage?:object}} options
     */
    function createKnowledgeBrowser(options = {}) {
      const fetchBrowse =
        typeof options.fetchBrowse === 'function' ? options.fetchBrowse : async () => ({ ok: false, error: new Error('fs.browse unavailable') })
      const storage = options.storage ?? null
      const store = createStore(emptyBrowseState())
      let seq = 0
      const patch = (next) => {
        store.set((state) => ({ ...state, ...next }))
        return store.getSnapshot()
      }
      const readLastDir = () => {
        try {
          const raw = storage?.getItem?.(LS_KNOWLEDGE_BROWSE_DIR)
          return typeof raw === 'string' ? raw.trim() : ''
        } catch {
          return ''
        }
      }
      const writeLastDir = (dir) => {
        try {
          if (dir) storage?.setItem?.(LS_KNOWLEDGE_BROWSE_DIR, dir)
          else storage?.removeItem?.(LS_KNOWLEDGE_BROWSE_DIR)
        } catch {
          /* quota / disabled storage: remembering the directory is best effort */
        }
      }
      /** Load `path` ('' = drive list). Stale answers are dropped; errors keep the current directory. */
      const load = async (path) => {
        const target = String(path ?? '').trim()
        const token = ++seq
        patch({ loading: true, error: null })
        let result
        try {
          result = await fetchBrowse(target !== '' ? { path: target } : {})
        } catch (error) {
          result = { ok: false, error }
        }
        if (token !== seq) return store.getSnapshot()
        if (result?.ok !== true) {
          const error = result?.error ?? new Error('fs.browse failed')
          // The current directory stays on screen: the user can refresh / go up and retry.
          return patch({ loading: false, error })
        }
        const normalized = normalizeBrowsePayload(result)
        const nextPath = normalized.mode === 'dir' ? normalized.path || target : ''
        const entries = sortBrowseEntries(
          normalized.entries.filter(
            (entry) => entry.kind === 'dir' || (entry.kind === 'file' && isMarkdownName(entry.name)),
          ),
        )
        if (normalized.mode === 'dir' && nextPath !== '') writeLastDir(nextPath)
        return patch({
          loading: false,
          error: null,
          mode: normalized.mode,
          path: nextPath,
          parent:
            normalized.mode === 'dir'
              ? typeof normalized.parent === 'string'
                ? normalized.parent
                : parentBrowsePath(nextPath)
              : null,
          roots: normalized.roots,
          shortcuts: normalized.shortcuts,
          entries,
          truncated: normalized.truncated,
          scanned: normalized.scanned,
        })
      }
      return {
        store,
        state: () => store.getSnapshot(),
        /** Open a session: restore the last directory, else start at 「此电脑」. */
        async open(input = {}) {
          seq += 1
          patch({
            ...emptyBrowseState(),
            open: true,
            dialogId: typeof input.dialogId === 'string' ? input.dialogId : null,
            workspaceRoot: typeof input.workspaceRoot === 'string' ? input.workspaceRoot : '',
            loading: true,
          })
          const lastDir = readLastDir()
          if (lastDir !== '') {
            const restored = await load(lastDir)
            if (!restored.error) return restored
            // remembered directory vanished / unreadable → fall back to the drive list
          }
          return load('')
        },
        /** Navigate to an absolute directory (`''` = drive list). */
        go(path) {
          if (!store.getSnapshot().open) return Promise.resolve(store.getSnapshot())
          return load(path)
        },
        /** One level up; the drive root's parent is the drive list. */
        up() {
          if (!store.getSnapshot().open) return Promise.resolve(store.getSnapshot())
          return load(parentBrowsePath(store.getSnapshot().path) ?? '')
        },
        /** Refetch the current directory. */
        refresh() {
          const state = store.getSnapshot()
          return load(state.mode === 'dir' ? state.path : '')
        },
        /** Select a listed Markdown file (only files of the current listing). */
        select(path) {
          if (typeof path !== 'string' || path === '') return store.getSnapshot()
          const entry = store.getSnapshot().entries.find((item) => item.path === path && item.kind === 'file')
          if (!entry) return store.getSnapshot()
          return patch({ selected: path })
        },
        /** Close the session; in-flight answers are dropped. */
        close() {
          seq += 1
          patch({ open: false, loading: false, error: null })
          return store.getSnapshot()
        },
      }
    }

    /**
     * The canvas context menu (§1.1): exactly ONE item — 「增加已有知识」. Kept pure so
     * the single-item requirement stays unit-testable; `onSelect` receives the anchor
     * captured at the click point.
     */
    function canvasMenuItems(options = {}) {
      const anchor = options.anchor
      return [
        {
          id: 'add-existing-knowledge',
          label: options.label ?? '',
          menuAction: 'add-existing-knowledge',
          onSelect: () => {
            if (typeof options.onSelect === 'function') options.onSelect(anchor)
          },
        },
      ]
    }

    /**
     * Session id used to build a native `dsh-resource://file/session/...` address for
     * a knowledge document (spec §5): current session → knowledge source session →
     * any session whose cwd is the workspace root.
     */
    function resolveKnowledgeResourceSession(options = {}) {
      const doc = options.doc ?? {}
      const rowsInput = options.sessions
      const sessions = Array.isArray(rowsInput)
        ? rowsInput
        : rowsInput && typeof rowsInput === 'object'
          ? Object.values(rowsInput)
          : []
      const currentSessionId = typeof options.currentSessionId === 'string' && options.currentSessionId !== '' ? options.currentSessionId : undefined
      if (currentSessionId) return currentSessionId
      const source = doc.source
      if (source && source.kind === 'session' && typeof source.id === 'string' && source.id !== '') return source.id
      const root = normPath(options.workspaceRoot)
      if (root !== '') {
        const sameWorkspace = sessions.find((row) => row && typeof row.id === 'string' && normPath(row.cwd) === root)
        if (sameWorkspace) return sameWorkspace.id
      }
      const fallback = sessions.find((row) => row && typeof row.id === 'string')
      return fallback ? fallback.id : undefined
    }

    /** Best-effort absolute path extraction from native document-action slot props. */
    function knowledgeDocPathFromProps(props) {
      if (!props || typeof props !== 'object') return undefined
      const candidates = [
        props.absolutePath,
        props.filePath,
        props.documentPath,
        props.path,
        props.document?.absolutePath,
        props.document?.path,
        props.file?.absolutePath,
        props.file?.path,
        props.doc?.absolutePath,
        props.doc?.path,
        props.resource?.absolutePath,
        props.resource?.path,
        props.resource?.file?.path,
        props.resource?.params?.absolutePath,
        props.resource?.params?.path,
        props.target?.absolutePath,
        props.target?.path,
        props.params?.absolutePath,
        props.params?.path,
      ]
      for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
      }
      // Some builds only expose the native resource URL (`dsh-resource://file/...`).
      const uris = [
        props.url,
        props.uri,
        props.href,
        props.resourceUri,
        props.resource?.url,
        props.resource?.uri,
        props.resource?.href,
        props.tab?.url,
        props.document?.url,
        props.document?.uri,
        props.params?.url,
      ]
      for (const candidate of uris) {
        if (typeof candidate !== 'string' || candidate.trim() === '') continue
        const resolved = resolveResourceUri(candidate)
        if (resolved) return resolved.path
      }
      return undefined
    }

    // ---------------------------------------------------------------- 4. graph model (pure)
    function sessionInWorkspace(row, root, sessionIds) {
      if (!root) return true
      if (sessionIds && sessionIds.has(row.id)) return true
      const cwd = normPath(row.cwd)
      if (!cwd) return !sessionIds || sessionIds.size === 0
      const normalizedRoot = normPath(root)
      return cwd === normalizedRoot || cwd.startsWith(normalizedRoot + '/')
    }

    /**
     * Build the session map graph from client snapshot data + host knowledge.
     * Pure: same input → same output (used by unit tests and UI).
     *
     * @param {object} input
     * @param {Array} input.sessions            client session rows (list.byId values)
     * @param {object} input.workspace          client workspace item (workspaceId/path/sessionIds) or {path}
     * @param {Array} [input.archivedSessionIds]
     * @param {Array} [input.knowledge]         host map.load knowledge[]
     * @param {Array} [input.references]        host map.load references[]
     * @param {Array} [input.knowledgeLinks]    host map.load knowledgeLinks[] (Obsidian wiki)
     * @param {Array} [input.pendingKnowledge]  client-only in-flight generation placeholders
     * @param {string} [input.pendingKnowledgeTitle] fallback title for placeholders
     * @param {object} [input.options]          { showSubagents, showArchived }
     * @returns {{nodes:Array, edges:Array, byKey:Map, parentOf:Map, childrenOf:Map, roots:Array, options:object}}
     */
    function buildGraph(input) {
      const rows = Array.isArray(input?.sessions) ? input.sessions : []
      const knowledge = Array.isArray(input?.knowledge) ? input.knowledge : []
      const references = Array.isArray(input?.references) ? input.references : []
      // UX v2: Host-resolved Obsidian wiki edges + client-only pending placeholders.
      const knowledgeLinks = normalizeKnowledgeLinks(input?.knowledgeLinks)
      const pendingKnowledge = Array.isArray(input?.pendingKnowledge) ? input.pendingKnowledge : []
      const pendingKnowledgeTitle = typeof input?.pendingKnowledgeTitle === 'string' ? input.pendingKnowledgeTitle : undefined
      const workspace = input?.workspace ?? {}
      const options = input?.options ?? {}
      const showSubagents = options.showSubagents === true
      const showArchived = options.showArchived !== false
      const archivedSet = new Set(Array.isArray(input?.archivedSessionIds) ? input.archivedSessionIds : [])
      const root = workspace?.path ?? workspace?.root
      const workspaceSessionIds = new Set(Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : [])
      // A blank session is normally not map content, but the current session must be
      // present so the map can open centred on it (seen as "新会话").
      const currentSessionId = typeof input?.currentSessionId === 'string' ? input.currentSessionId : undefined
      const blankSessionLabel =
        typeof input?.blankSessionLabel === 'string' && input.blankSessionLabel !== '' ? input.blankSessionLabel : '新会话'
      const waitingRaw = input?.waitingSessionIds
      const waitingIds =
        waitingRaw instanceof Set
          ? waitingRaw
          : new Set(Array.isArray(waitingRaw) ? waitingRaw.filter((id) => typeof id === 'string') : [])
      const rootTitle =
        (typeof workspace?.title === 'string' && workspace.title.trim() !== '' ? workspace.title.trim() : undefined) ||
        (typeof root === 'string' ? (root.split(/[\\/]/u).filter(Boolean).pop() ?? undefined) : undefined) ||
        '工作区根'

      const includedRows = []
      for (const row of rows) {
        if (!row || typeof row.id !== 'string') continue
        if (row.origin === 'subagent' && !showSubagents) continue
        if (!sessionInWorkspace(row, root, workspaceSessionIds)) continue
        // blank sessions carry no conversation (a fresh session is not map content;
        // it also used to be mistaken for the workspace root card) — except the
        // current one, which anchors the on-open focus.
        if (row.blank === true && row.id !== currentSessionId) continue
        if (!showArchived && archivedSet.has(row.id)) continue
        includedRows.push(row)
      }
      includedRows.sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0) || String(a.id).localeCompare(String(b.id)))

      const nodes = []
      const byKey = new Map()
      const parentOf = new Map()
      const childrenOf = new Map()
      const edgeMap = new Map()
      const edges = []

      // 0) the workspace root is a visible node (mind-map "root card") and the parent
      // of every top-level session/knowledge node.
      const rootNode = { key: ROOT_KEY, kind: 'root', id: 'root', title: rootTitle, updatedAt: 0, root: typeof root === 'string' ? root : undefined }
      nodes.push(rootNode)
      byKey.set(ROOT_KEY, rootNode)

      const pushEdge = (edge) => {
        if (edgeMap.has(edge.key)) return
        edgeMap.set(edge.key, edge)
        edges.push(edge)
        if (edge.kind !== 'reference') {
          parentOf.set(edge.to, edge.from)
          const kids = childrenOf.get(edge.from)
          if (kids) kids.push(edge.to)
          else childrenOf.set(edge.from, [edge.to])
        }
      }

      for (const row of includedRows) {
        const key = `session:${row.id}`
        const node = {
          key,
          kind: 'session',
          id: row.id,
          title: row.blank === true ? blankSessionLabel : titleOf(row) || row.id,
          running: Boolean(row.running),
          waiting: waitingIds.has(row.id),
          blank: Boolean(row.blank),
          archived: archivedSet.has(row.id),
          updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
          parentId: typeof row.parentId === 'string' ? row.parentId : undefined,
          cwd: row.cwd,
          formatStatus: row.formatStatus,
          origin: row.origin,
        }
        nodes.push(node)
        byKey.set(key, node)
      }

      const knowledgeList = knowledge
        .filter((doc) => doc && typeof doc.id === 'string')
        .slice()
        .sort((a, b) => (a.updatedAt ?? a.createdAt ?? 0) - (b.updatedAt ?? b.createdAt ?? 0) || String(a.id).localeCompare(String(b.id)))
      for (const doc of knowledgeList) {
        const key = `knowledge:${doc.id}`
        const node = {
          key,
          kind: 'knowledge',
          id: doc.id,
          title: typeof doc.title === 'string' && doc.title !== '' ? doc.title : doc.id,
          path: doc.path,
          tags: Array.isArray(doc.tags) ? doc.tags : [],
          source: doc.source,
          sourceSessionId:
            doc.source && doc.source.kind === 'session' && typeof doc.source.id === 'string' ? doc.source.id : undefined,
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
          archived: false,
        }
        nodes.push(node)
        byKey.set(key, node)
      }

      // 0b) client-only pending knowledge placeholders (spec §3): an in-flight
      // generation shows up immediately as a knowledge card next to its source.
      for (const pending of pendingKnowledge) {
        const node = pendingKnowledgeNode(pending, { titleFallback: pendingKnowledgeTitle })
        if (!node || byKey.has(node.key)) continue
        nodes.push(node)
        byKey.set(node.key, node)
      }

      // 1) fork edges: parentId must be present in the graph
      for (const node of nodes) {
        if (node.kind !== 'session' || !node.parentId) continue
        const parentKey = `session:${node.parentId}`
        if (!byKey.has(parentKey)) continue
        pushEdge({ key: `fork:${parentKey}->${node.key}`, kind: 'fork', from: parentKey, to: node.key })
      }
      // 1b) recorded fork edges: forks performed by this plugin, recorded in
      // `layout.forkParents` because DSH >= 0.2.2 no longer writes `parentSession`
      // for ordinary forks (`docs/architecture.md#compatibility`). A native parentId
      // always wins; self/cycles and invisible parents fall back to the root.
      const recordedForkParents =
        input?.layout && typeof input.layout === 'object' && input.layout.forkParents && typeof input.layout.forkParents === 'object'
          ? input.layout.forkParents
          : {}
      for (const childId of Object.keys(recordedForkParents).sort()) {
        const parentId = recordedForkParents[childId]
        if (typeof childId !== 'string' || typeof parentId !== 'string') continue
        if (childId === parentId) continue
        const childKey = `session:${childId}`
        const parentKey = `session:${parentId}`
        if (!byKey.has(childKey) || !byKey.has(parentKey)) continue
        if (parentOf.has(childKey)) continue
        // cycle guard: walking up from the proposed parent must never reach the child
        let cursor = parentKey
        let cycle = false
        let guard = 0
        while (cursor !== undefined && cursor !== ROOT_KEY && guard < 10000) {
          if (cursor === childKey) {
            cycle = true
            break
          }
          cursor = parentOf.get(cursor)
          guard += 1
        }
        if (cycle) continue
        pushEdge({ key: `forkrec:${parentKey}->${childKey}`, kind: 'fork', from: parentKey, to: childKey, recorded: true })
      }
      // Manual attach bookkeeping is needed before the knowledge edges: a knowledge
      // card the user hung somewhere by hand must NOT also keep its frontmatter
      // `source` edge (one visible parent, exactly like dragging a card in a mind map).
      // Sessions keep their native lineage rule: only parentless / hand-attached
      // sessions can be re-parented.
      const manualRaw =
        input?.layout && typeof input.layout === 'object' && input.layout.parents && typeof input.layout.parents === 'object'
          ? input.layout.parents
          : {}
      const manualParent = new Map()
      /** Valid manual parent for `childKey`, or `undefined` when there is none. */
      const manualTargetOf = (childKey) => {
        const parentKey = manualRaw[childKey]
        if (typeof parentKey !== 'string' || parentKey === '') return undefined
        if (childKey === ROOT_KEY || parentKey === ROOT_KEY || childKey === parentKey) return undefined
        if (!byKey.has(childKey) || !byKey.has(parentKey)) return undefined
        return parentKey
      }
      const wouldCycleFrom = (startKey, childKey) => {
        let cursor = startKey
        let guard = 0
        while (cursor !== undefined && cursor !== ROOT_KEY && guard < 10000) {
          if (cursor === childKey) return true
          cursor = parentOf.get(cursor)
          guard += 1
        }
        return false
      }
      // 2) knowledge edges from frontmatter source (knowledge source may chain).
      // A hand-attached knowledge card skips this edge (see step 3).
      for (const node of nodes) {
        if (node.kind !== 'knowledge') continue
        if (manualTargetOf(node.key) !== undefined) continue
        const source = node.source
        if (!source || typeof source !== 'object') continue
        const sourceKey =
          source.kind === 'session' && typeof source.id === 'string'
            ? `session:${source.id}`
            : source.kind === 'knowledge' && typeof source.id === 'string'
              ? `knowledge:${source.id}`
              : undefined
        if (!sourceKey || !byKey.has(sourceKey) || sourceKey === node.key) continue
        pushEdge({ key: `knowledge:${sourceKey}->${node.key}`, kind: 'knowledge', from: sourceKey, to: node.key })
      }
      // 2b) pending knowledge: synthesize the knowledge edge from its source node so
      // the placeholder is laid out/drawn exactly like a saved knowledge entry.
      for (const node of nodes) {
        if (node.pending !== true) continue
        const sourceKey = pendingKnowledgeSourceKey(node)
        if (!sourceKey || sourceKey === node.key || !byKey.has(sourceKey)) continue
        pushEdge({ key: `knowledge:${sourceKey}->${node.key}`, kind: 'knowledge', from: sourceKey, to: node.key })
      }
      // 3) manual attach edges: the user dragged a node under another node. This is view
      // organization only (persisted in layout.parents); session logs and knowledge
      // files are untouched. Knowledge cards always win over their `source` edge;
      // sessions only when they have no native lineage yet.
      for (const [childKey] of Object.entries(manualRaw)) {
        const parentKey = manualTargetOf(childKey)
        if (parentKey === undefined) continue
        const childNode = byKey.get(childKey)
        if (parentOf.has(childKey) && childNode?.kind !== 'knowledge') continue
        if (wouldCycleFrom(parentKey, childKey)) continue
        manualParent.set(childKey, parentKey)
        pushEdge({ key: `manual:${parentKey}->${childKey}`, kind: 'manual', from: parentKey, to: childKey })
      }
      // 4) root edges for every node whose visible parent does not exist
      for (const node of nodes) {
        if (node.key === ROOT_KEY) continue
        if (parentOf.has(node.key)) continue
        pushEdge({ key: `root:${node.key}`, kind: 'root', from: ROOT_KEY, to: node.key, synthesized: true })
      }
      // 5) reference edges from the host index (they never participate in hierarchy)
      const refSeen = new Set()
      for (const ref of references) {
        if (!ref || typeof ref.fromSessionId !== 'string') continue
        const fromKey = `session:${ref.fromSessionId}`
        const toKey =
          ref.toKind === 'session' && typeof ref.toId === 'string'
            ? `session:${ref.toId}`
            : ref.toKind === 'knowledge' && typeof ref.toId === 'string'
              ? `knowledge:${ref.toId}`
              : undefined
        if (!toKey || fromKey === toKey) continue
        if (!byKey.has(fromKey) || !byKey.has(toKey)) continue
        const key = `ref:${fromKey}->${toKey}`
        if (refSeen.has(key)) continue
        refSeen.add(key)
        edges.push({ key, kind: 'reference', from: fromKey, to: toKey, firstSeenAt: ref.firstSeenAt })
      }
      // 6) Obsidian wiki links resolved by the Host (knowledge → knowledge). Same
      // yellow dashed `reference` style as citations, but never part of the hierarchy:
      // they are pushed directly (not through `pushEdge`) so layout ignores them.
      // They coexist with index reference edges (different key prefix, both visible).
      for (const link of knowledgeLinks) {
        const fromKey = `knowledge:${link.fromId}`
        const toKey = `knowledge:${link.toId}`
        if (fromKey === toKey || !byKey.has(fromKey) || !byKey.has(toKey)) continue
        const key = `wiki:${fromKey}->${toKey}`
        if (edgeMap.has(key)) continue
        const edge = { key, kind: 'reference', from: fromKey, to: toKey, wiki: true }
        edgeMap.set(key, edge)
        edges.push(edge)
      }

      // deterministic child order (oldest updated first, then key)
      for (const [parentKey, kids] of childrenOf) {
        kids.sort((a, b) => (byKey.get(a)?.updatedAt ?? 0) - (byKey.get(b)?.updatedAt ?? 0) || a.localeCompare(b))
        childrenOf.set(parentKey, kids)
      }
      const roots = nodes.filter((node) => !parentOf.has(node.key)).map((node) => node.key)

      // (B) Reference chains are layout hints only: they never become fork edges,
      // but root-level sessions that cite each other are placed as an outline chain
      // (older/cited session on the left, citing/newer session one step right).
      const continuation = deriveContinuationLayout(nodes, edges, byKey, parentOf, childrenOf, roots)

      return {
        nodes,
        edges,
        byKey,
        parentOf,
        childrenOf,
        roots,
        manualParent,
        layoutRoots: continuation.roots,
        layoutRootSet: continuation.rootSet,
        layoutChildrenOf: continuation.childrenOf,
        continuationParent: continuation.parentOf,
        options: { showSubagents, showArchived },
        archivedSessionIds: archivedSet,
        knowledgeLinks,
      }
    }

    /**
     * (B) Derive the spatial "continuation" chains used by layout only.
     *
     * Rules:
     *  - only `reference` edges between two top-level (direct child of root) session
     *    nodes take part; a real fork/knowledge/manual parent wins;
     *  - each citing session contributes at most its earliest citation, so a session
     *    gets at most one layout parent and reading order is old -> new;
     *  - cycles are skipped, so layout always terminates;
     *  - semantic edges are untouched: reference edges stay `reference`.
     *
     * @returns {{childrenOf: Map<string,string[]>, roots: string[], rootSet: Set<string>, parentOf: Map<string,string>}}
     */
    function deriveContinuationLayout(nodes, edges, byKey, parentOf, childrenOf, semanticRoots) {
      const sessionKeys = new Set(nodes.filter((node) => node.kind === 'session').map((node) => node.key))
      const isTopLevel = (key) => parentOf.get(key) === ROOT_KEY && sessionKeys.has(key)
      const INF = Number.POSITIVE_INFINITY
      const rankOf = (edge) => [
        Number.isFinite(edge.firstSeenAt) ? edge.firstSeenAt : INF,
        -(byKey.get(edge.to)?.updatedAt ?? 0),
      ]
      // earliest citation per citing session
      const citationOf = new Map()
      for (const edge of edges) {
        if (edge.kind !== 'reference') continue
        if (edge.from === edge.to) continue
        if (!isTopLevel(edge.from) || !isTopLevel(edge.to)) continue
        const previous = citationOf.get(edge.from)
        if (previous === undefined) {
          citationOf.set(edge.from, edge)
          continue
        }
        const next = rankOf(edge)
        const prev = rankOf(previous)
        if (next[0] < prev[0] || (next[0] === prev[0] && next[1] < prev[1])) citationOf.set(edge.from, edge)
      }
      const ordered = [...citationOf.values()].sort(
        (a, b) =>
          (Number.isFinite(a.firstSeenAt) ? a.firstSeenAt : INF) - (Number.isFinite(b.firstSeenAt) ? b.firstSeenAt : INF) ||
          a.from.localeCompare(b.from),
      )
      const layoutParent = new Map()
      const wouldCycle = (child, parent) => {
        let cursor = parent
        let guard = 0
        while (cursor !== undefined && guard < 10000) {
          if (cursor === child) return true
          cursor = layoutParent.get(cursor)
          guard += 1
        }
        return false
      }
      for (const edge of ordered) {
        if (layoutParent.has(edge.from)) continue
        if (wouldCycle(edge.from, edge.to)) continue
        layoutParent.set(edge.from, edge.to)
      }
      const layoutChildren = new Map()
      for (const [parentKey, kids] of childrenOf) layoutChildren.set(parentKey, kids.slice())
      for (const [childKey, parentKey] of layoutParent) {
        const rootKids = layoutChildren.get(ROOT_KEY)
        if (rootKids !== undefined) {
          const index = rootKids.indexOf(childKey)
          if (index >= 0) rootKids.splice(index, 1)
        }
        const kids = layoutChildren.get(parentKey)
        if (kids === undefined) layoutChildren.set(parentKey, [childKey])
        else if (!kids.includes(childKey)) kids.push(childKey)
      }
      for (const [parentKey, kids] of layoutChildren) {
        kids.sort((a, b) => (byKey.get(a)?.updatedAt ?? 0) - (byKey.get(b)?.updatedAt ?? 0) || a.localeCompare(b))
        layoutChildren.set(parentKey, kids)
      }
      return { childrenOf: layoutChildren, roots: semanticRoots, rootSet: new Set(semanticRoots), parentOf: layoutParent }
    }

    function nodeMatchesQuery(node, query) {
      if (!query) return true
      const q = query.toLowerCase()
      if (String(node.title ?? '').toLowerCase().includes(q)) return true
      if (node.kind === 'knowledge') {
        if (Array.isArray(node.tags) && node.tags.some((tag) => String(tag).toLowerCase().includes(q))) return true
        if (String(node.path ?? '').toLowerCase().includes(q)) return true
      }
      return false
    }

    /**
     * View-level filtering (does not change layout positions).
     * @returns {{nodes:Array, edges:Array, keys:Set, matches:Set}}
     */
    function filterGraph(graph, options = {}) {
      const query = String(options.query ?? '').trim()
      const filter = options.filter ?? 'all'
      const knowledgeHits = new Set(options.knowledgeHits ?? [])
      const unreadIds =
        options.unreadIds instanceof Set ? options.unreadIds : new Set(Array.isArray(options.unreadIds) ? options.unreadIds : [])
      const keepNode = (node) => {
        // The workspace root card is the visual anchor of the map; it stays visible
        // under every filter so a filtered graph never loses its parent.
        if (node.kind === 'root') return true
        if (filter === 'session' && node.kind !== 'session') return false
        if (filter === 'knowledge' && node.kind !== 'knowledge') return false
        if (filter === 'running' && !(node.kind === 'session' && node.running)) return false
        if (filter === 'archived' && !(node.kind === 'session' && node.archived)) return false
        if (filter === 'unread' && !(node.kind === 'session' && unreadIds.has(node.id))) return false
        if (query) {
          if (!nodeMatchesQuery(node, query) && !(node.kind === 'knowledge' && knowledgeHits.has(node.id))) return false
        }
        return true
      }
      const nodes = graph.nodes.filter(keepNode)
      const keys = new Set(nodes.map((node) => node.key))
      const edges = graph.edges.filter(
        (edge) => (edge.from === ROOT_KEY || keys.has(edge.from)) && keys.has(edge.to),
      )
      const matches = new Set(query ? nodes.map((node) => node.key) : [])
      return { nodes, edges, keys, matches, layoutRootSet: graph.layoutRootSet }
    }

    function computeDepths(graph, collapsed) {
      const layoutChildrenOf = graph.layoutChildrenOf ?? graph.childrenOf
      const layoutRoots = graph.layoutRoots ?? graph.roots
      const hidden = new Set()
      const markHidden = (key) => {
        for (const kid of layoutChildrenOf.get(key) ?? []) {
          if (hidden.has(kid)) continue
          hidden.add(kid)
          markHidden(kid)
        }
      }
      for (const key of collapsed) markHidden(key)
      const depths = new Map()
      const visited = new Set()
      const visit = (key, depth) => {
        if (visited.has(key)) return
        visited.add(key)
        depths.set(key, depth)
        if (collapsed.has(key) || hidden.has(key)) return
        for (const kid of layoutChildrenOf.get(key) ?? []) visit(kid, depth + 1)
      }
      for (const rootKey of layoutRoots) visit(rootKey, 0)
      for (const node of graph.nodes) if (!depths.has(node.key)) depths.set(node.key, 0)
      return { depths, hidden }
    }

    // ---------------------------------------------------------------- 5. layout (pure)
    /**
     * Simplified Reingold–Tilford tidy tree: roots on the left, children to the
     * right, leaves stacked vertically, parents centered on their children.
     * Collapsed nodes only occupy their own slot.
     */
    function tidyLayout(graph, options = {}) {
      const collapsed = new Set(options.collapsed ?? [])
      const xGap = options.xGap ?? GAP_X
      const yGap = options.yGap ?? GAP_Y
      const layoutChildrenOf = graph.layoutChildrenOf ?? graph.childrenOf
      const layoutRoots = graph.layoutRoots ?? graph.roots
      const positions = {}
      let slot = 0
      const visiting = new Set()
      const visit = (key, depth) => {
        if (positions[key] !== undefined) return positions[key].y
        if (visiting.has(key)) return 0
        visiting.add(key)
        const kids = collapsed.has(key) ? [] : layoutChildrenOf.get(key) ?? []
        let y
        if (kids.length === 0) {
          y = slot * yGap
          slot += 1
        } else {
          let first
          let last
          for (const kid of kids) {
            const kidY = visit(kid, depth + 1)
            if (first === undefined) first = kidY
            last = kidY
          }
          y = ((first ?? 0) + (last ?? 0)) / 2
        }
        positions[key] = { x: depth * xGap, y }
        visiting.delete(key)
        return y
      }
      for (const rootKey of layoutRoots) visit(rootKey, 0)
      for (const node of graph.nodes) {
        if (positions[node.key] === undefined) {
          positions[node.key] = { x: 0, y: slot * yGap }
          slot += 1
        }
      }
      return positions
    }

    function boundsOfPositions(positions, cardW = CARD_W, cardH = CARD_H) {
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      let count = 0
      for (const pos of Object.values(positions)) {
        if (!pos) continue
        count += 1
        if (pos.x < minX) minX = pos.x
        if (pos.y < minY) minY = pos.y
        if (pos.x + cardW > maxX) maxX = pos.x + cardW
        if (pos.y + cardH > maxY) maxY = pos.y + cardH
      }
      if (count === 0) return { x: 0, y: 0, width: 0, height: 0, empty: true }
      return { x: minX, y: minY, width: maxX - minX, height: maxY - minY, empty: false }
    }

    /**
     * Full layout: tidy auto positions, manual positions win, and unplaced
     * descendants of manual nodes are incrementally placed with collision
     * push-down. Collapsed subtrees are removed from the result.
     */
    function computeLayout(graph, options = {}) {
      const saved = options.saved && typeof options.saved === 'object' ? options.saved : {}
      const collapsed = new Set(options.collapsed ?? [])
      for (const key of Object.keys(saved)) if (saved[key]?.collapsed) collapsed.add(key)
      const xGap = options.xGap ?? GAP_X
      const yGap = options.yGap ?? GAP_Y
      const cardW = options.cardW ?? CARD_W
      const cardH = options.cardH ?? CARD_H
      const auto = tidyLayout(graph, { collapsed, xGap, yGap })
      const positions = {}
      const manualKeys = new Set()
      for (const node of graph.nodes) {
        const manual = saved[node.key]
        if (manual && Number.isFinite(manual.x) && Number.isFinite(manual.y)) {
          positions[node.key] = { x: manual.x, y: manual.y }
          manualKeys.add(node.key)
        } else if (auto[node.key]) {
          positions[node.key] = { x: auto[node.key].x, y: auto[node.key].y }
        }
      }
      const placedIncremental = []
      const overlaps = (candidate) => {
        for (const key of manualKeys) {
          const pos = positions[key]
          if (!pos) continue
          if (Math.abs(pos.x - candidate.x) < cardW + 16 && Math.abs(pos.y - candidate.y) < cardH + 10) return true
        }
        for (const pos of placedIncremental) {
          if (Math.abs(pos.x - candidate.x) < cardW + 16 && Math.abs(pos.y - candidate.y) < cardH + 10) return true
        }
        return false
      }
      const placeSubtree = (parentKey) => {
        if (collapsed.has(parentKey)) return
        const parentPos = positions[parentKey]
        if (!parentPos) return
        const kids = (graph.layoutChildrenOf ?? graph.childrenOf).get(parentKey) ?? []
        kids.forEach((kidKey, index) => {
          if (manualKeys.has(kidKey)) return
          const desired = { x: parentPos.x + xGap, y: parentPos.y + index * yGap }
          let candidate = desired
          let guard = 0
          while (overlaps(candidate) && guard < 400) {
            candidate = { x: candidate.x, y: candidate.y + 10 }
            guard += 1
          }
          placedIncremental.push(candidate)
          positions[kidKey] = candidate
          placeSubtree(kidKey)
        })
      }
      for (const key of manualKeys) placeSubtree(key)

      const { hidden } = computeDepths(graph, collapsed)
      for (const key of hidden) delete positions[key]

      const depths = new Map()
      const visited = new Set()
      const layoutChildrenOf = graph.layoutChildrenOf ?? graph.childrenOf
      const layoutRoots = graph.layoutRoots ?? graph.roots
      const visitDepth = (key, depth) => {
        if (visited.has(key)) return
        visited.add(key)
        depths.set(key, depth)
        for (const kid of layoutChildrenOf.get(key) ?? []) visitDepth(kid, depth + 1)
      }
      for (const rootKey of layoutRoots) visitDepth(rootKey, 0)
      for (const node of graph.nodes) if (!depths.has(node.key)) depths.set(node.key, 0)

      return { positions, depths, collapsed, hidden, manualKeys, bounds: boundsOfPositions(positions, cardW, cardH) }
    }

    function fitViewport(bounds, width, height, padding = 64) {
      if (!bounds || bounds.empty || !width || !height) return { x: 40, y: 40, zoom: 1 }
      const usableW = Math.max(80, width - padding * 2)
      const usableH = Math.max(80, height - padding * 2)
      const zoom = clamp(Math.min(usableW / Math.max(1, bounds.width), usableH / Math.max(1, bounds.height)), MIN_ZOOM, 1.35)
      const x = (width - bounds.width * zoom) / 2 - bounds.x * zoom
      const y = (height - bounds.height * zoom) / 2 - bounds.y * zoom
      return { x, y, zoom }
    }

    function worldRectOf(view, width, height, margin = 0) {
      const zoom = view.zoom || 1
      return {
        x0: (0 - view.x) / zoom - margin,
        y0: (0 - view.y) / zoom - margin,
        x1: (width - view.x) / zoom + margin,
        y1: (height - view.y) / zoom + margin,
      }
    }

    function isRectVisible(rect, position, cardW = CARD_W, cardH = CARD_H) {
      if (!rect || !position) return false
      return position.x + cardW >= rect.x0 && position.x <= rect.x1 && position.y + cardH >= rect.y0 && position.y <= rect.y1
    }

    // ---------------------------------------------------------------- 5b. overview LOD (pure)
    /**
     * Below `OVERVIEW_ZOOM` the map draws dots instead of cards. Titles must stay
     * readable at that zoom, and edges must connect to the dots (not to the empty
     * card boxes). This section owns the screen-space label placement:
     *  - a label prefers the right of its dot, then above it, then below it;
     *  - deeper nodes (children) pick their anchor first, so a parent yields;
     *  - labels keep a 2px canvas margin and never overlap another label/dot.
     */
    const OVERVIEW_DOT_RADIUS = 4.5
    const OVERVIEW_ROOT_RADIUS = 7
    const OVERVIEW_KNOWLEDGE_RADIUS = 4
    // Warning (待回答) / done (待读) session dots read as 10px dots in the tree; at
    // overview zoom that is a 5px canvas radius (idle keeps the original 4.5px dot).
    const OVERVIEW_SESSION_STATE_RADIUS = 5
    const OVERVIEW_LABEL_GAP = 7
    const OVERVIEW_LABEL_TEXT_HEIGHT = 13
    const MAX_OVERVIEW_LABELS = 1200

    function overviewRadiusOf(node) {
      if (!node) return OVERVIEW_DOT_RADIUS
      if (node.kind === 'root') return OVERVIEW_ROOT_RADIUS
      if (node.kind === 'knowledge') return OVERVIEW_KNOWLEDGE_RADIUS
      return OVERVIEW_DOT_RADIUS
    }

    /**
     * Session marker in the overview LOD (pure,). Reuses the exact native
     * status language of the sidebar tree / map cards — warning > ongoing > done >
     * idle — but maps it to what the dot LOD can draw:
     *  - idle    → tertiary grey dot, 4.5px (the pre-existing overview dot)
     *  - ongoing → 14px native spinner, rendered as a DOM overlay (no canvas dot:
     *              a grey dot would peek out of the spinner centre)
     *  - done    → success green dot, 5px (≈10px, same as the tree dot; sidecar unread)
     *  - warning → warn amber dot, 5px (pendingInteraction approval/plan-review/question)
     * root / knowledge / archived nodes are not session statuses; the canvas keeps
     * their brand / knowledge / muted styling and callers must not call this helper
     * for them.
     *
     * @param {object} status `uiSession.sessionStatus` entry
     * @param {{unread?: boolean}} [options] our sidecar unread (`unreadIds.has(id)`)
     * @returns {{state:'idle'|'ongoing'|'done'|'warning', marker:'dot'|'spinner',
     *   colorKey:'idle'|'success'|'warn'|null, radius:number}}
     */
    function overviewSessionVisual(status, options = {}) {
      const { state } = sessionStatusVisual(status, options)
      if (state === 'ongoing') return { state, marker: 'spinner', colorKey: null, radius: 0 }
      if (state === 'warning') return { state, marker: 'dot', colorKey: 'warn', radius: OVERVIEW_SESSION_STATE_RADIUS }
      if (state === 'done') return { state, marker: 'dot', colorKey: 'success', radius: OVERVIEW_SESSION_STATE_RADIUS }
      return { state: 'idle', marker: 'dot', colorKey: 'idle', radius: OVERVIEW_DOT_RADIUS }
    }

    /** Native 14px spinner markup reused by the overview DOM overlay (same SVG/CSS). */
    const OVERVIEW_SPINNER_HTML =
      '<svg class="dsm-status-spinner" data-dsm-status="ongoing" data-state="ongoing" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
      '<g class="dsm-status-motion"><circle class="dsm-status-track" cx="12" cy="12" r="9.5"/>' +
      '<circle class="dsm-status-arc" cx="12" cy="12" r="9.5"/></g></svg>'

    /**
     * Candidate label anchors around one dot, in priority order: right -> above -> below.
     * @returns {{placement:'right'|'above'|'below', x:number, y:number, align:CanvasTextAlign, baseline:CanvasTextBaseline, rect:{x:number,y:number,w:number,h:number}}[]}
     */
    function overviewLabelCandidates(cx, cy, radius, textWidth, textHeight = OVERVIEW_LABEL_TEXT_HEIGHT, gap = OVERVIEW_LABEL_GAP) {
      const halfW = textWidth / 2
      return [
        {
          placement: 'right',
          x: cx + radius + gap,
          y: cy,
          align: 'left',
          baseline: 'middle',
          rect: { x: cx + radius + gap, y: cy - textHeight / 2, w: textWidth, h: textHeight },
        },
        {
          placement: 'above',
          x: cx,
          y: cy - radius - gap,
          align: 'center',
          baseline: 'bottom',
          rect: { x: cx - halfW, y: cy - radius - gap - textHeight, w: textWidth, h: textHeight },
        },
        {
          placement: 'below',
          x: cx,
          y: cy + radius + gap,
          align: 'center',
          baseline: 'top',
          rect: { x: cx - halfW, y: cy + radius + gap, w: textWidth, h: textHeight },
        },
      ]
    }

    function rectsOverlap(a, b, pad = 1) {
      return a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y
    }

    /** Small screen-space rect index so hundreds of labels collide-check in O(1)-ish. */
    function makeRectIndex(cell = 64) {
      const cells = new Map()
      const cellRange = (rect) => ({
        x0: Math.floor(rect.x / cell),
        x1: Math.floor((rect.x + rect.w) / cell),
        y0: Math.floor(rect.y / cell),
        y1: Math.floor((rect.y + rect.h) / cell),
      })
      return {
        insert(rect) {
          const range = cellRange(rect)
          for (let gx = range.x0; gx <= range.x1; gx += 1) {
            for (let gy = range.y0; gy <= range.y1; gy += 1) {
              const key = `${gx}:${gy}`
              const bucket = cells.get(key)
              if (bucket) bucket.push(rect)
              else cells.set(key, [rect])
            }
          }
        },
        collides(rect) {
          const range = cellRange(rect)
          for (let gx = range.x0; gx <= range.x1; gx += 1) {
            for (let gy = range.y0; gy <= range.y1; gy += 1) {
              const bucket = cells.get(`${gx}:${gy}`)
              if (!bucket) continue
              for (const other of bucket) if (rectsOverlap(rect, other)) return true
            }
          }
          return false
        },
      }
    }

    /**
     * Compute the overview dots and their titles in screen coordinates.
     * @returns {{dots:Array<{key:string,kind:string,node:object,cx:number,cy:number,r:number}>, labels:Array<{key:string,kind:string,text:string,x:number,y:number,align:string,baseline:string,placement:string}>}}
     */
    function computeOverviewFrame({ nodes, positions, depths, view, size, measure, pad = 40 } = {}) {
      const zoom = Number(view?.zoom) || 1
      const viewX = Number(view?.x) || 0
      const viewY = Number(view?.y) || 0
      const width = Math.max(0, Number(size?.w) || 0)
      const height = Math.max(0, Number(size?.h) || 0)
      const dots = []
      for (const node of nodes ?? []) {
        const position = positions?.[node.key]
        if (!position) continue
        const cx = (position.x + CARD_W / 2) * zoom + viewX
        const cy = (position.y + CARD_H / 2) * zoom + viewY
        if (cx < -pad || cx > width + pad || cy < -pad || cy > height + pad) continue
        dots.push({ key: node.key, kind: node.kind, node, cx, cy, r: overviewRadiusOf(node) })
      }
      const index = makeRectIndex()
      for (const dot of dots) {
        const margin = dot.r + 2
        index.insert({ x: dot.cx - margin, y: dot.cy - margin, w: margin * 2, h: margin * 2 })
      }
      const ordered = dots.slice().sort((a, b) => {
        const depthA = depths?.get?.(a.key) ?? 0
        const depthB = depths?.get?.(b.key) ?? 0
        // children pick first, then top-most in screen order for deterministic results
        if (depthA !== depthB) return depthB - depthA
        if (a.cy !== b.cy) return a.cy - b.cy
        return String(a.key).localeCompare(String(b.key))
      })
      const labels = []
      for (const dot of ordered) {
        if (labels.length >= MAX_OVERVIEW_LABELS) break
        let text = String(dot.node?.title ?? dot.key)
        if (text.length > 30) text = `${text.slice(0, 29)}…`
        const textWidth = Math.max(8, measure ? Number(measure(text)) || 0 : text.length * 6.4)
        const rawCandidates = overviewLabelCandidates(dot.cx, dot.cy, dot.r, textWidth)
        // Center anchors are clamped horizontally so a node near a canvas edge keeps its
        // title on screen (the dot itself may sit outside the visible area's margin).
        const candidates = rawCandidates.map((candidate) => {
          if (candidate.align !== 'center') return candidate
          const maxX = Math.max(2, width - 2 - candidate.rect.w)
          const x = Math.min(Math.max(candidate.rect.x, 2), maxX)
          if (x === candidate.rect.x) return candidate
          const rect = { ...candidate.rect, x }
          return { ...candidate, x: x + rect.w / 2, rect }
        })
        let chosen = null
        for (const candidate of candidates) {
          const rect = candidate.rect
          if (rect.x < 2 || rect.y < 2 || rect.x + rect.w > width - 2 || rect.y + rect.h > height - 2) continue
          if (index.collides(rect)) continue
          chosen = candidate
          break
        }
        if (!chosen) {
          // all three anchors collide: keep the "below" anchor and push it down/up
          const below = candidates[2]
          for (let step = 1; step <= 6 && chosen === null; step += 1) {
            const offset = step * (OVERVIEW_LABEL_TEXT_HEIGHT + 2)
            for (const dy of [offset, -offset]) {
              const rect = { ...below.rect, y: below.rect.y + dy }
              if (rect.y < 2 || rect.y + rect.h > height - 2) continue
              if (index.collides(rect)) continue
              chosen = { ...below, y: below.y + dy, rect }
              break
            }
          }
          if (!chosen) chosen = below
        }
        index.insert(chosen.rect)
        labels.push({
          key: dot.key,
          kind: dot.kind,
          text,
          x: chosen.x,
          y: chosen.y,
          align: chosen.align,
          baseline: chosen.baseline,
          placement: chosen.placement,
        })
      }
      return { dots, labels }
    }

    /** Dot-to-dot edge geometry (used instead of the card-box edges in overview). */
    function overviewEdgeSegment(fromCenter, toCenter, fromRadius, toRadius) {
      const dx = toCenter.x - fromCenter.x
      const dy = toCenter.y - fromCenter.y
      const distance = Math.hypot(dx, dy) || 1
      if (distance <= fromRadius + toRadius + 4) {
        // dots touch/overlap: draw through the centers, the dots paint over the ends
        return { start: { x: fromCenter.x, y: fromCenter.y }, end: { x: toCenter.x, y: toCenter.y } }
      }
      const ux = dx / distance
      const uy = dy / distance
      return {
        start: { x: fromCenter.x + ux * (fromRadius + 1.5), y: fromCenter.y + uy * (fromRadius + 1.5) },
        end: { x: toCenter.x - ux * (toRadius + 1.5), y: toCenter.y - uy * (toRadius + 1.5) },
      }
    }

    // ---------------------------------------------------------------- 6. rpc
    /**
     * Direct same-origin POST for the plugin channel.
     *
     * The Host registers `/session-map/<endpoint>` as a WebServer prefix route with the
     * documented RPC envelope. DSH's bundled connection client posts to the same route,
     * but its URL/origin handling is not stable across builds: Desktop 0.3 serves the
     * UI from the `dsh-app://app` scheme, and a request that reaches the Host with that
     * (non-loopback) `Origin` is refused with HTTP 403 by the browser-trust fence
     * (`isSameAuthorityOrigin`). A *relative* fetch stays inside the shell's own scheme,
     * where the shell forwards it with its private credential and no Origin header.
     *
     * Used as a fallback only: the platform transport remains the primary path.
     * @param {string} endpoint - Host endpoint name (also the URL suffix)
     * @param {unknown} payload - endpoint payload
     * @param {AbortSignal} [signal]
     * @returns {Promise<unknown>} the endpoint value
     */
    async function directRpcCall(endpoint, payload, signal) {
      if (typeof fetch !== 'function') {
        throw Object.assign(new Error('fetch unavailable'), { code: 'E_TRANSPORT' })
      }
      const rpcId = `dsm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      let response
      try {
        response = await fetch(`${CHANNEL}/${endpoint}`, {
          method: 'POST',
          credentials: 'include',
          cache: 'no-store',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: payload ?? {} }),
          signal,
        })
      } catch (error) {
        throw Object.assign(new Error(`transport failure for ${CHANNEL}/${endpoint}: ${error?.message ?? error}`), {
          code: 'E_TRANSPORT',
          cause: error,
        })
      }
      const text = await response.text()
      if (!response.ok) {
        throw Object.assign(new Error(`transport failure for ${CHANNEL}/${endpoint}: HTTP ${response.status}`), {
          code: 'E_TRANSPORT',
          status: response.status,
        })
      }
      let body
      try {
        body = JSON.parse(text)
      } catch {
        throw Object.assign(new Error(`invalid RPC response for ${CHANNEL}/${endpoint}`), { code: 'E_TRANSPORT' })
      }
      if (!body || body.type !== 'server-response' || body.rpcId !== rpcId) {
        throw Object.assign(new Error(`unexpected RPC envelope for ${CHANNEL}/${endpoint}`), { code: 'E_TRANSPORT' })
      }
      const result = body.result
      if (result && result.ok === true) return result.value
      const error = result?.error ?? { code: 'E_UNKNOWN', message: 'unknown rpc failure', details: {} }
      const failure = new Error(error.message ?? error.code ?? 'rpc failure')
      failure.code = error.code ?? 'E_UNKNOWN'
      failure.details = error.details ?? {}
      throw failure
    }

    function makeRpc(ctx) {
      /** Sticky switch: once the direct path proved usable, keep using it. */
      let preferDirect = false
      let fallbackLogged = false
      const transportFailure = (error) =>
        Boolean(
          error &&
            (error.code === 'E_TRANSPORT' ||
              (typeof error.message === 'string' && error.message.includes('transport failure'))),
        )
      const call = async (endpoint, payload, options = {}) => {
        const connection = ctx?.get?.('connection')
        if (!connection?.rpc?.call) {
          const unavailable = new Error('connection.rpc unavailable')
          unavailable.code = 'E_TRANSPORT'
          // No platform transport at all: go straight to the documented channel.
          return directRpcCall(endpoint, payload, options.signal)
        }
        const signal = options.signal
        let timer
        let abortController
        let effectiveSignal = signal
        if (options.timeoutMs && typeof AbortController === 'function') {
          abortController = new AbortController()
          if (signal) {
            if (signal.aborted) abortController.abort(signal.reason)
            else signal.addEventListener('abort', () => abortController.abort(signal.reason), { once: true })
          }
          timer = setTimeout(() => abortController.abort(new Error(`timeout after ${options.timeoutMs}ms`)), options.timeoutMs)
          effectiveSignal = abortController.signal
        }
        try {
          if (preferDirect) return await directRpcCall(endpoint, payload, effectiveSignal)
          try {
            const result = await connection.rpc.call(CHANNEL, endpoint, payload ?? {}, effectiveSignal)
            if (result && result.ok === true) return result.value
            const error = result?.error ?? { code: 'E_UNKNOWN', message: 'unknown rpc failure', details: {} }
            const failure = new Error(error.message ?? error.code ?? 'rpc failure')
            failure.code = error.code ?? 'E_UNKNOWN'
            failure.details = error.details ?? {}
            throw failure
          } catch (error) {
            const plain = error && typeof error.code !== 'string' ? Object.assign(new Error(error?.message ?? String(error)), { code: 'E_TRANSPORT', cause: error }) : error
            // Only a transport-level refusal is worth a second attempt: a business error
            // (E_INVALID / E_INTERNAL …) came from the Host and would repeat verbatim.
            if (!transportFailure(plain)) throw plain
            const direct = await directRpcCall(endpoint, payload, effectiveSignal).catch((directError) => {
              directError.platformError = plain
              throw directError
            })
            preferDirect = true
            if (!fallbackLogged) {
              fallbackLogged = true
              console.info(
                '[dsh-session-mapper] using direct channel /session-map (platform transport refused: ' +
                  `${plain?.message ?? plain}; origin=${globalThis.location?.origin ?? 'n/a'})`,
              )
            }
            return direct
          }
        } catch (error) {
          if (error && (error.name === 'AbortError' || (error.code === 'ABORT_ERR' && effectiveSignal?.aborted))) {
            const cancelled = new Error('cancelled')
            cancelled.code = 'E_CANCELLED'
            throw cancelled
          }
          throw error
        } finally {
          if (timer) clearTimeout(timer)
        }
      }
      return { call }
    }

    // ---------------------------------------------------------------- 7. stores
    function createPrefsStore(ctx) {
      const defaults = {
        sidebarMode: 'tree',
        showArchived: true,
        showSubagents: false,
        hintShown: false,
        lastFilter: 'all',
        // Smart native-list expansion (docs/usage.md#sidebar-tree): switching
        // tree → native opens only the Workspaces that still need the user. On by
        // default (design decision (2026-11-28)); it overwrites the user's manual expansion memory,
        // which the settings hint says explicitly.
        smartNativeExpansion: true,
        smartNativeKeepCurrent: false,
      }
      const stored = readUiPrefs()
      const store = createStore({ ...defaults, ...(stored && typeof stored === 'object' ? stored : {}) })
      const baseSet = store.set
      store.set = (patch) => {
        const current = store.getSnapshot()
        const next = { ...current, ...(typeof patch === 'function' ? patch(current) : patch) }
        baseSet(next)
        writeUiPrefs(next)
      }
      return store
    }

    function createUiStore() {
      const store = createStore({ dialogs: [], toasts: [], menu: null })
      const timers = new Map()
      // A dialog component can own its dismiss semantics (e.g. GenerateDialog aborts
      // the in-flight RPC on ✕ / Esc / mask click). Registered through onDismiss.
      const dismissHandlers = new Map()
      const api = {
        store,
        pushDialog(dialog) {
          const id = dialog.id ?? uid('dialog')
          const entry = { ...dialog, id }
          store.set((state) => ({ ...state, dialogs: [...state.dialogs, entry] }))
          return id
        },
        onDismiss(id, handler) {
          dismissHandlers.set(id, handler)
          return () => {
            if (dismissHandlers.get(id) === handler) dismissHandlers.delete(id)
          }
        },
        /** Single dismiss entry point used by ✕, mask click, Esc and programmatic close. */
        dismissDialog(id) {
          const handler = dismissHandlers.get(id)
          dismissHandlers.delete(id)
          if (typeof handler === 'function') {
            try {
              handler()
            } catch (error) {
              console.warn('[dsh-session-mapper] dialog dismiss failed:', error)
            }
            return
          }
          const dialog = store.getSnapshot().dialogs.find((candidate) => candidate.id === id)
          api.closeDialog(id)
          if (typeof dialog?.resolve === 'function') dialog.resolve(undefined)
        },
        closeDialog(id) {
          dismissHandlers.delete(id)
          store.set((state) => ({ ...state, dialogs: state.dialogs.filter((dialog) => dialog.id !== id) }))
        },
        updateDialog(id, patch) {
          store.set((state) => ({
            ...state,
            dialogs: state.dialogs.map((dialog) => (dialog.id === id ? { ...dialog, ...patch } : dialog)),
          }))
        },
        getDialog(id) {
          return store.getSnapshot().dialogs.find((dialog) => dialog.id === id)
        },
        confirm(options) {
          return new Promise((resolve) => {
            api.pushDialog({ type: 'confirm', props: options ?? {}, resolve })
          })
        },
        prompt(options) {
          return new Promise((resolve) => {
            api.pushDialog({ type: 'prompt', props: options ?? {}, resolve })
          })
        },
        alert(options) {
          return new Promise((resolve) => {
            api.pushDialog({ type: 'alert', props: options ?? {}, resolve })
          })
        },
        toast(message, options = {}) {
          const id = uid('toast')
          store.set((state) => ({ ...state, toasts: [...state.toasts, { id, message, action: options.action }] }))
          const timer = setTimeout(() => api.dismissToast(id), options.durationMs ?? 4200)
          timers.set(id, timer)
          return id
        },
        dismissToast(id) {
          const timer = timers.get(id)
          if (timer) {
            clearTimeout(timer)
            timers.delete(id)
          }
          store.set((state) => ({ ...state, toasts: state.toasts.filter((toast) => toast.id !== id) }))
        },
        openMenu(menu) {
          store.set((state) => ({ ...state, menu }))
        },
        closeMenu() {
          if (store.getSnapshot().menu) store.set((state) => ({ ...state, menu: null }))
        },
        dispose() {
          for (const timer of timers.values()) clearTimeout(timer)
          timers.clear()
        },
      }
      return api
    }

    function cacheKeyOf(root) {
      return `${LS_CACHE_PREFIX}${hashString(normPath(root))}`
    }

    function readMapCache(root) {
      try {
        const raw = localStorage.getItem(cacheKeyOf(root))
        if (!raw) return undefined
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object') return undefined
        if (normPath(parsed.root) !== normPath(root)) return undefined
        return parsed
      } catch {
        return undefined
      }
    }

    function writeMapCache(root, snapshot) {
      try {
        const payload = {
          savedAt: Date.now(),
          root,
          revision: snapshot.revision ?? 0,
          workspaceKey: snapshot.workspaceKey,
          workspaceTitle: snapshot.workspace?.title,
          layout: snapshot.layout ?? { nodes: {} },
          knowledge: (snapshot.knowledge ?? []).slice(0, 400),
          references: (snapshot.references ?? []).slice(0, 1500),
          knowledgeLinks: normalizeKnowledgeLinks(snapshot.knowledgeLinks).slice(0, 1500),
          indexStatus: snapshot.indexStatus ?? { running: false, scanned: 0, total: 0 },
          settings: snapshot.settings ?? null,
        }
        localStorage.setItem(cacheKeyOf(root), JSON.stringify(payload))
      } catch {
        /* quota / disabled storage: cache is best effort */
      }
    }

    /** Host `activity` map: `{sessionId:{lastTurnEndAt,lastTurnEndSeq,lastTurnEndReason}}`. */
    function normalizeActivity(value) {
      const out = {}
      if (!value || typeof value !== 'object') return out
      for (const [sessionId, raw] of Object.entries(value)) {
        if (typeof sessionId !== 'string' || sessionId === '' || !raw || typeof raw !== 'object') continue
        const lastTurnEndAt = readTimestampOf(raw.lastTurnEndAt)
        if (lastTurnEndAt <= 0) continue
        const reason = typeof raw.lastTurnEndReason === 'string' ? raw.lastTurnEndReason : undefined
        const seq = finiteTime(raw.lastTurnEndSeq)
        out[sessionId] = {
          lastTurnEndAt,
          ...(seq === undefined ? {} : { lastTurnEndSeq: seq }),
          ...(reason === undefined ? {} : { lastTurnEndReason: reason }),
        }
      }
      return out
    }

    /** Host `reads` map: `{sessionId: at}` (ms). */
    function normalizeReads(value) {
      const out = {}
      if (!value || typeof value !== 'object') return out
      for (const [sessionId, raw] of Object.entries(value)) {
        if (typeof sessionId !== 'string' || sessionId === '') continue
        const at = readTimestampOf(raw)
        if (at > 0) out[sessionId] = at
      }
      return out
    }

    function normalizeHostSnapshot(value) {
      const layout = value?.layout && typeof value.layout === 'object' ? value.layout : {}
      const nodes = layout.nodes && typeof layout.nodes === 'object' ? layout.nodes : {}
      const viewport = layout.viewport && typeof layout.viewport === 'object' ? layout.viewport : null
      const parents = layout.parents && typeof layout.parents === 'object' && !Array.isArray(layout.parents) ? layout.parents : {}
      // Fork lineage recorded by the plugin itself (DSH >= 0.2.2 ordinary forks
      // carry no native `parentSession`; docs/architecture.md#compatibility).
      const forkParents =
        layout.forkParents && typeof layout.forkParents === 'object' && !Array.isArray(layout.forkParents)
          ? layout.forkParents
          : {}
      return {
        revision: Number.isFinite(value?.revision) ? value.revision : 0,
        workspaceKey: typeof value?.workspaceKey === 'string' ? value.workspaceKey : undefined,
        workspace: value?.workspace && typeof value.workspace === 'object' ? value.workspace : undefined,
        layout: { nodes, parents, forkParents, viewport },
        knowledge: Array.isArray(value?.knowledge) ? value.knowledge : [],
        references: Array.isArray(value?.references) ? value.references : [],
        // UX v2: Obsidian wiki links resolved by the Host (knowledge id → knowledge id)
        knowledgeLinks: normalizeKnowledgeLinks(value?.knowledgeLinks),
        indexStatus:
          value?.indexStatus && typeof value.indexStatus === 'object'
            ? {
                running: Boolean(value.indexStatus.running),
                scanned: Number(value.indexStatus.scanned) || 0,
                total: Number(value.indexStatus.total) || 0,
              }
            : { running: false, scanned: 0, total: 0 },
        settings: value?.settings && typeof value.settings === 'object' ? value.settings : null,
        // v0.2 unread data (absent on older Hosts → empty, feature stays dormant)
        activity: normalizeActivity(value?.activity),
        reads: normalizeReads(value?.reads),
        // v0.9 manual "mark as unread" flags (§8A.1): `{sessionId: markedAt}`
        manualUnread: normalizeReads(value?.manualUnread),
        unreadBaselineAt: readTimestampOf(value?.unreadBaselineAt),
      }
    }

    function errorTextOf(error, t) {
      if (!error) return ''
      const code = error.code
      if (code === 'E_TRANSPORT') return `${t('hostError')}${error.message ?? ''}`
      // Surface the admitted-peer label when the Host rejects the caller: it is
      // the one fact needed to diagnose deployment differences (v0.8.0).
      const peerKind = error?.details?.principalKind
      const peerSuffix = typeof peerKind === 'string' && peerKind !== '' ? ` (peer=${peerKind})` : ''
      return `${code ? `[${code}] ` : ''}${error.message ?? String(error)}${peerSuffix}`
    }

    /**
     * Host map data store: `map.load` snapshot + `map.delta` polling + debounced
     * `map.saveLayout`. Independent of the panel so `__dsm_test.map.ready()`
     * works while the map is closed.
     */
    function createMapData(ctx, deps) {
      const empty = {
        loaded: false,
        loading: false,
        error: null,
        errorCode: null,
        loadedAt: 0,
        loadSeq: 0,
        workspaceRoot: null,
        // Toolbar workspace switcher: explicit root the user pinned for the map view
        // (null = follow the workspace of the current session).
        displayRoot: null,
        workspaceKey: undefined,
        workspace: undefined,
        revision: 0,
        layout: { nodes: {}, parents: {}, forkParents: {}, viewport: null },
        knowledge: [],
        references: [],
        knowledgeLinks: [],
        indexStatus: { running: false, scanned: 0, total: 0 },
        settings: null,
        fromCache: false,
        saveError: null,
        // v0.2 unread state: Host sidecar mirrors + page-local optimistic reads
        activity: {},
        reads: {},
        optimisticReads: {},
        // v0.9 manual unread (§8A): Host mirror + page-local mark/clear intents
        manualUnread: {},
        optimisticManualUnread: {},
        optimisticManualClears: {},
        unreadBaselineAt: 0,
      }
      const store = createStore(empty)
      // P1-3: load/delta responses are bound to the workspace root + a generation
      // counter, so a slow response for workspace A can never land on workspace B.
      let loadGeneration = 0
      let inflight = null // { root, generation, promise }
      let deltaInFlight = null // { root, promise }
      let deltaFailures = 0
      let saveTimer = null
      let savePromise = null
      let saveQueued = false
      // P1-2: a debounced layout write is bound to the root it was queued in, so a
      // workspace switch can never write workspace A's coordinates into B's sidecar.
      let pendingSave = null // { root, nodes }
      let failedSave = null
      let override = null
      // §8A optimistic-manual bookkeeping (): when a page-local
      // `map.markUnread` succeeds, record it so a later snapshot that predates our write
      // cannot drop the optimistic flag (otherwise a load/delta racing the 150ms RPC
      // debounce would flicker the green dot for a poll interval).
      const manualUnreadAcked = new Map() // sessionId -> ackedAt (RPC success time)
      const ackedManualUnreadNow = () => Object.fromEntries(manualUnreadAcked)
      const rpc = deps.rpc
      const t = deps.t
      const notify = typeof deps.notify === 'function' ? deps.notify : () => {}

      const set = (patch) => store.set((state) => ({ ...state, ...(typeof patch === 'function' ? patch(state) : patch) }))
      const activeWorkspaceNow = () => resolveCurrentWorkspace(sessionsSnapshot(ctx), workspacesSnapshot(ctx), ctx)
      // Kept for every caller that operates on the app's active workspace (settings,
      // current-session priority, tests).
      const workspaceNow = activeWorkspaceNow
      /** The workspace the map currently shows: the toolbar pin or the active one. */
      const displayedWorkspaceNow = () =>
        resolveDisplayWorkspace(sessionsSnapshot(ctx), workspacesSnapshot(ctx), ctx, store.getSnapshot().displayRoot)

      /**
       * Record a successful `map.markUnread` for `sessionId` (called by the read tracker).
       * Only timestamps are kept, and only the newest ack per session matters.
       */
      function confirmOptimisticManualUnread(sessionId, markedAt) {
        if (typeof sessionId !== 'string' || sessionId === '') return false
        const at = readTimestampOf(markedAt)
        if (at <= 0) return false
        manualUnreadAcked.set(sessionId, Math.max(manualUnreadAcked.get(sessionId) ?? 0, at))
        return true
      }

      function cancelPendingSave() {
        if (saveTimer) {
          clearTimeout(saveTimer)
          saveTimer = null
        }
        pendingSave = null
        failedSave = null
        saveQueued = false
      }

      function toSaveNodes(nodes) {
        return Object.entries(nodes ?? {})
          .filter(([, position]) => position && Number.isFinite(position.x) && Number.isFinite(position.y))
          .map(([key, position]) => ({
            key,
            x: position.x,
            y: position.y,
            ...(position.collapsed === undefined ? {} : { collapsed: Boolean(position.collapsed) }),
          }))
      }

      async function load(options = {}) {
        if (override !== null) {
          const workspace = displayedWorkspaceNow()
          const snapshot = normalizeHostSnapshot(override)
          const previous = store.getSnapshot()
          set({
            ...snapshot,
            optimisticReads: pruneOptimisticReads(snapshot.reads, previous.optimisticReads),
            // hostOverride applies a snapshot "now": a mark older than it is stale
            optimisticManualUnread: pruneOptimisticManualUnread(snapshot.manualUnread, previous.optimisticManualUnread, {
              snapshotAt: Date.now(),
              acknowledged: ackedManualUnreadNow(),
            }),
            optimisticManualClears: pruneOptimisticManualClears(snapshot.manualUnread, previous.optimisticManualClears),
            workspaceRoot: workspace.item?.path ?? null,
            workspace: workspace.item ? { key: undefined, root: workspace.item.path, title: workspace.item.title } : undefined,
            loaded: true,
            loading: false,
            error: null,
            loadedAt: Date.now(),
            loadSeq: previous.loadSeq + 1,
          })
          return store.getSnapshot()
        }
        const workspace = displayedWorkspaceNow()
        const root = workspace.item?.path
        const current = store.getSnapshot()
        if (!root) {
          cancelPendingSave()
          loadGeneration += 1
          manualUnreadAcked.clear()
          set({
            loaded: true,
            loading: false,
            workspaceRoot: null,
            workspace: undefined,
            error: null,
            layout: { nodes: {}, parents: {}, forkParents: {}, viewport: null },
            knowledge: [],
            references: [],
            knowledgeLinks: [],
            revision: 0,
            saveError: null,
            activity: {},
            reads: {},
            optimisticReads: {},
            manualUnread: {},
            optimisticManualUnread: {},
            optimisticManualClears: {},
            unreadBaselineAt: 0,
          })
          return store.getSnapshot()
        }
        if (!options.force && current.loaded && current.workspaceRoot === root && Date.now() - current.loadedAt < 30000) return current
        if (inflight && inflight.root === root) return inflight.promise
        // flush a debounced layout write bound to the previous workspace first
        if (current.workspaceRoot && current.workspaceRoot !== root) {
          void flushSave()
          deltaFailures = 0
        }
        const generation = ++loadGeneration
        const cached = readMapCache(root)
        // Workspace switch: the previous workspace's activity/reads must never leak into
        // the new one. A same-root refresh keeps them (and the optimistic reads) so a
        // manual refresh does not make red dots flicker or revive. The first load after
        // page start (root null → known root) keeps optimistic reads: the read tracker
        // may already have marked the current session before the workspace resolved.
        const rootChanged = Boolean(current.workspaceRoot) && current.workspaceRoot !== root
        if (rootChanged) manualUnreadAcked.clear()
        set({
          loaded: false,
          loading: true,
          error: null,
          errorCode: null,
          saveError: null,
          workspaceRoot: root,
          ...(rootChanged
            ? {
                activity: {},
                reads: {},
                optimisticReads: {},
                manualUnread: {},
                optimisticManualUnread: {},
                optimisticManualClears: {},
                unreadBaselineAt: 0,
              }
            : {}),
          workspaceKey: cached?.workspaceKey,
          workspace: cached
            ? { title: cached.workspaceTitle }
            : workspace.item
              ? { key: undefined, root, title: workspace.item.title }
              : undefined,
          revision: cached?.revision ?? 0,
          layout: cached?.layout
            ? {
                nodes: cached.layout.nodes && typeof cached.layout.nodes === 'object' ? cached.layout.nodes : {},
                parents:
                  cached.layout.parents && typeof cached.layout.parents === 'object' && !Array.isArray(cached.layout.parents)
                    ? cached.layout.parents
                    : {},
                forkParents:
                  cached.layout.forkParents && typeof cached.layout.forkParents === 'object' && !Array.isArray(cached.layout.forkParents)
                    ? cached.layout.forkParents
                    : {},
                viewport: cached.layout.viewport && typeof cached.layout.viewport === 'object' ? cached.layout.viewport : null,
              }
            : { nodes: {}, parents: {}, forkParents: {}, viewport: null },
          knowledge: Array.isArray(cached?.knowledge) ? cached.knowledge : [],
          references: Array.isArray(cached?.references) ? cached.references : [],
          knowledgeLinks: normalizeKnowledgeLinks(cached?.knowledgeLinks),
          indexStatus: cached?.indexStatus ?? empty.indexStatus,
          settings: cached?.settings ?? null,
          fromCache: Boolean(cached),
        })
        const promise = (async () => {
          try {
            // Snapshot time basis for optimistic-unread reconciliation: the Host state
            // is at least as new as when we dispatched the request (conservative — a
            // response can never be older than its request).
            const loadStartedAt = Date.now()
            const value = await rpc.call('map.load', { workspaceRoot: root }, { timeoutMs: HOST_TIMEOUT_MS })
            if (generation !== loadGeneration || store.getSnapshot().workspaceRoot !== root) return store.getSnapshot()
            const snapshot = normalizeHostSnapshot(value)
            const previous = store.getSnapshot()
            set({
              ...snapshot,
              // local optimistic reads win over a stale sidecar read
              optimisticReads: pruneOptimisticReads(snapshot.reads, previous.optimisticReads),
              // same for manual unread mark/clear intents (§8A); a snapshot newer than
              // the local mark is authoritative also for REMOVALS (other window clear)
              optimisticManualUnread: pruneOptimisticManualUnread(snapshot.manualUnread, previous.optimisticManualUnread, {
                snapshotAt: loadStartedAt,
                acknowledged: ackedManualUnreadNow(),
              }),
              optimisticManualClears: pruneOptimisticManualClears(snapshot.manualUnread, previous.optimisticManualClears),
              loaded: true,
              loading: false,
              error: null,
              errorCode: null,
              loadedAt: Date.now(),
              loadSeq: previous.loadSeq + 1,
              workspaceRoot: root,
              fromCache: false,
            })
            writeMapCache(root, value)
            return store.getSnapshot()
          } catch (error) {
            if (generation !== loadGeneration || store.getSnapshot().workspaceRoot !== root) return store.getSnapshot()
            set({
              loaded: true,
              loading: false,
              error: errorTextOf(error, t),
              errorCode: error?.code ?? 'E_TRANSPORT',
              loadedAt: Date.now(),
            })
            return store.getSnapshot()
          } finally {
            if (inflight && inflight.generation === generation) inflight = null
          }
        })()
        inflight = { root, generation, promise }
        return promise
      }

      async function ensureLoaded() {
        const current = store.getSnapshot()
        if (current.loaded && !current.error && current.workspaceRoot) return current
        return load({ force: true })
      }

      async function pollDelta() {
        if (override !== null) return
        let current = store.getSnapshot()
        // Page-refresh fallback (2026-11-09): if the map panel is never opened, the
        // background unread sync is the only poller. Hydrate the sidecar BEFORE asking
        // for a delta — a null `workspaceRoot` used to disable unread silently until the
        // user opened the full-screen map (F5 lost manual unread; isolated verification repro).
        if (!current.loaded) {
          try {
            await ensureLoaded()
          } catch (error) {
            console.info('[dsh-session-mapper] pollDelta hydrate skipped:', error?.code ?? error?.message ?? error)
            return
          }
          if (override !== null) return
          current = store.getSnapshot()
        }
        const root = current.workspaceRoot
        if (!root || current.loading) return
        if (deltaInFlight && deltaInFlight.root === root) return deltaInFlight.promise
        const generation = loadGeneration
        const promise = (async () => {
          try {
            // Snapshot time basis for optimistic-unread reconciliation (see map.load):
            // a delta requested after a local mark is authoritative for removals too.
            const deltaStartedAt = Date.now()
            const value = await rpc.call('map.delta', { workspaceRoot: root, sinceRevision: current.revision }, { timeoutMs: HOST_TIMEOUT_MS })
            // stale response / workspace switched meanwhile: never merge it
            if (generation !== loadGeneration || store.getSnapshot().workspaceRoot !== root) return
            deltaFailures = 0
            const patch = {}
            if (Number.isFinite(value?.revision)) patch.revision = value.revision
            if (Array.isArray(value?.knowledge)) patch.knowledge = value.knowledge
            if (Array.isArray(value?.references)) patch.references = value.references
            // UX v2: wiki link edges (absent → no change; present → replace the set)
            if (Array.isArray(value?.knowledgeLinks)) patch.knowledgeLinks = normalizeKnowledgeLinks(value.knowledgeLinks)
            if (value?.indexStatus && typeof value.indexStatus === 'object') {
              patch.indexStatus = {
                running: Boolean(value.indexStatus.running),
                scanned: Number(value.indexStatus.scanned) || 0,
                total: Number(value.indexStatus.total) || 0,
              }
            }
            // v0.2 unread: merge only the changed maps the Host chose to send
            const activityPatch = value?.activity && typeof value.activity === 'object' ? normalizeActivity(value.activity) : {}
            const readsPatch = value?.reads && typeof value.reads === 'object' ? normalizeReads(value.reads) : {}
            const baselinePatch = readTimestampOf(value?.unreadBaselineAt)
            // v0.9 manual unread (§8A.2): when the client is behind the Host sends the
            // FULL map, so it replaces the local mirror (a removed entry must disappear).
            const manualPatch =
              value?.manualUnread && typeof value.manualUnread === 'object' ? normalizeReads(value.manualUnread) : null
            if (Array.isArray(value?.titleUpdates) && value.titleUpdates.length > 0) {
              // Host fallback for first-message titles: apply through native rename so the
              // list projection (and therefore tree/map/toolbar) refreshes immediately.
              await applyTitleUpdates(ctx, value.titleUpdates)
              // the rename RPC yielded: a workspace switch during it must not merge a
              // stale delta into the new workspace (same invariant as load/delta).
              if (generation !== loadGeneration || store.getSnapshot().workspaceRoot !== root) return
            }
            if (Object.keys(patch).length > 0) set(patch)
            if (
              Object.keys(activityPatch).length > 0 ||
              Object.keys(readsPatch).length > 0 ||
              baselinePatch > 0 ||
              manualPatch !== null
            ) {
              set((state) => {
                const next = { ...state }
                if (Object.keys(activityPatch).length > 0) next.activity = { ...state.activity, ...activityPatch }
                if (baselinePatch > 0) next.unreadBaselineAt = baselinePatch
                if (Object.keys(readsPatch).length > 0) {
                  next.reads = { ...state.reads, ...readsPatch }
                  next.optimisticReads = pruneOptimisticReads(next.reads, state.optimisticReads)
                }
                if (manualPatch !== null) {
                  next.manualUnread = manualPatch
                  next.optimisticManualUnread = pruneOptimisticManualUnread(manualPatch, state.optimisticManualUnread, {
                    snapshotAt: deltaStartedAt,
                    acknowledged: ackedManualUnreadNow(),
                  })
                  next.optimisticManualClears = pruneOptimisticManualClears(manualPatch, state.optimisticManualClears)
                }
                return next
              })
            }
            if (store.getSnapshot().error) set({ error: null, errorCode: null })
          } catch (error) {
            if (generation !== loadGeneration || store.getSnapshot().workspaceRoot !== root) return
            deltaFailures += 1
            if (deltaFailures >= 2 && !store.getSnapshot().error && !store.getSnapshot().fromCache) {
              set({ error: errorTextOf(error, t), errorCode: error?.code ?? 'E_TRANSPORT' })
            }
          } finally {
            if (deltaInFlight && deltaInFlight.root === root) deltaInFlight = null
          }
        })()
        deltaInFlight = { root, promise }
        return promise
      }

      function queueSaveNode(key, patch) {
        const current = store.getSnapshot()
        const root = current.workspaceRoot
        if (!root) return {}
        const nodes = { ...(current.layout?.nodes ?? {}) }
        const previous = nodes[key] && typeof nodes[key] === 'object' ? nodes[key] : {}
        const next = { ...previous, ...patch }
        if (!Number.isFinite(next.x) || !Number.isFinite(next.y)) {
          if (next.collapsed === undefined) delete nodes[key]
          else nodes[key] = { collapsed: Boolean(next.collapsed) }
        } else {
          nodes[key] = { x: next.x, y: next.y, ...(next.collapsed === undefined ? {} : { collapsed: Boolean(next.collapsed) }) }
        }
        set((state) => ({ ...state, layout: { ...state.layout, nodes } }))
        // flush a pending write that belongs to another workspace before rebinding
        if (pendingSave && pendingSave.root !== root) void flushSave()
        if (failedSave && failedSave.root !== root) failedSave = null
        pendingSave = { root, nodes }
        if (saveTimer) clearTimeout(saveTimer)
        saveTimer = setTimeout(() => {
          saveTimer = null
          void flushSave()
        }, SAVE_DEBOUNCE_MS)
        return nodes
      }

      async function flushSave() {
        if (override !== null) return
        if (saveTimer) {
          clearTimeout(saveTimer)
          saveTimer = null
        }
        if (savePromise) {
          saveQueued = true
          return savePromise
        }
        const job = pendingSave ?? failedSave
        if (!job) return
        pendingSave = null
        failedSave = null
        const payloadNodes = toSaveNodes(job.nodes)
        const current = store.getSnapshot()
        const viewport = current.workspaceRoot === job.root ? current.layout?.viewport : null
        const parents = current.workspaceRoot === job.root ? { ...(current.layout?.parents ?? {}) } : {}
        savePromise = (async () => {
          try {
            const value = await rpc.call(
              'map.saveLayout',
              { workspaceRoot: job.root, nodes: payloadNodes, parents, ...(viewport ? { viewport } : {}) },
              { timeoutMs: HOST_TIMEOUT_MS },
            )
            if (store.getSnapshot().workspaceRoot === job.root) {
              if (Number.isFinite(value?.revision)) set({ revision: value.revision })
              if (store.getSnapshot().saveError) set({ saveError: null })
            }
          } catch (error) {
            console.warn('[dsh-session-mapper] saveLayout failed:', error)
            failedSave = job
            set({ saveError: { root: job.root, at: Date.now(), message: errorTextOf(error, t) } })
            notify(t('saveLayoutFailed', { message: error?.message ?? String(error) }), {
              durationMs: 8000,
              action: {
                label: t('retry'),
                onClick: () => {
                  void flushSave()
                },
              },
            })
          } finally {
            savePromise = null
            // an edit arrived while the RPC was in flight (or a workspace switch asked
            // for a flush): submit the queued snapshot now instead of dropping it
            if (saveQueued) {
              saveQueued = false
              void flushSave()
            }
          }
        })()
        return savePromise
      }

      async function resetLayout() {
        if (override !== null) return
        const current = store.getSnapshot()
        if (!current.workspaceRoot) return
        cancelPendingSave()
        if (savePromise) {
          try {
            await savePromise
          } catch {
            /* ignore */
          }
        }
        await rpc.call('map.resetLayout', { workspaceRoot: current.workspaceRoot }, { timeoutMs: HOST_TIMEOUT_MS })
        set((state) => ({ ...state, layout: { ...state.layout, nodes: {}, viewport: null }, saveError: null }))
      }

      async function refreshIndex() {
        if (override !== null) return
        const current = store.getSnapshot()
        if (!current.workspaceRoot) return
        const active = activeWorkspaceNow()
        const displayed = displayedWorkspaceNow()
        // Only prioritise the current session for indexing when the map shows the
        // active workspace; a pinned workspace has no current session in it.
        const onActiveWorkspace =
          Boolean(displayed.item?.path && active.item?.path) && normPath(displayed.item.path) === normPath(active.item.path)
        try {
          await rpc.call(
            'index.refresh',
            {
              workspaceRoot: current.workspaceRoot,
              priority: 'active',
              ...(onActiveWorkspace && active.currentId ? { currentSessionId: active.currentId } : {}),
            },
            { timeoutMs: HOST_TIMEOUT_MS },
          )
        } catch (error) {
          console.info('[dsh-session-mapper] index.refresh skipped:', error?.message ?? error)
        }
      }

      function saveViewport(viewport) {
        if (!viewport || !Number.isFinite(viewport.zoom)) return
        set((state) => ({ ...state, layout: { ...state.layout, viewport } }))
      }

      /**
       * Attach (or detach with `null`) a root-level node under another node. The
       * relationship is a *layout* intent persisted in `layout.parents`; session
       * logs and knowledge files are never touched. Attaching drops the child's
       * free position so the tidy layout places it under its new parent.
       */
      function setManualParent(childKey, parentKey) {
        const current = store.getSnapshot()
        const root = current.workspaceRoot
        if (!root) return false
        if (typeof childKey !== 'string' || childKey === ROOT_KEY) return false
        const parents = { ...(current.layout?.parents ?? {}) }
        if (parentKey === null || parentKey === undefined || parentKey === ROOT_KEY) delete parents[childKey]
        else if (typeof parentKey === 'string' && parentKey !== childKey) parents[childKey] = parentKey
        else return false
        const nodes = { ...(current.layout?.nodes ?? {}) }
        if (parents[childKey] !== undefined) delete nodes[childKey]
        set((state) => ({ ...state, layout: { ...state.layout, nodes, parents } }))
        if (pendingSave && pendingSave.root !== root) void flushSave()
        if (failedSave && failedSave.root !== root) failedSave = null
        pendingSave = { root, nodes }
        if (saveTimer) clearTimeout(saveTimer)
        saveTimer = setTimeout(() => {
          saveTimer = null
          void flushSave()
        }, SAVE_DEBOUNCE_MS)
        return true
      }

      /**
       * Record the fork lineage of a child this plugin forked
       * (`childSessionId -> parentSessionId`).
       *
       * Platform fact (DSH >= 0.2.2, official design change): ordinary forks no
       * longer record `parentSession`, and the Client snapshot carries no
       * `parentId` for them, so the native session list also shows them as
       * roots. The plugin therefore records the relation for the forks *it*
       * performs and renders it as a recorded fork edge; a native `parentId`
       * always wins when the platform provides one.
       *
       * The optimistic store update keeps the map/tree correct immediately;
       * the RPC persists it into the sidecar (`layout.forkParents`).
       */
      function recordForkParent(childSessionId, parentSessionId, workspaceRootOverride) {
        const current = store.getSnapshot()
        const root = typeof workspaceRootOverride === 'string' && workspaceRootOverride !== '' ? workspaceRootOverride : current.workspaceRoot
        if (!root) return false
        if (typeof childSessionId !== 'string' || childSessionId === '') return false
        if (typeof parentSessionId !== 'string' || parentSessionId === '') return false
        if (childSessionId === parentSessionId) return false
        const forkParents = { ...(current.layout?.forkParents ?? {}) }
        forkParents[childSessionId] = parentSessionId
        set((state) => ({ ...state, layout: { ...state.layout, forkParents } }))
        void (async () => {
          try {
            await rpc.call(
              'map.recordForkParent',
              { workspaceRoot: root, childSessionId, parentSessionId },
              { timeoutMs: HOST_TIMEOUT_MS },
            )
          } catch (error) {
            // Non-blocking: the native list still works; the map loses only this
            // edge on the next reload. Surface it once for diagnosability.
            console.warn('[dsh-session-mapper] recordForkParent failed:', error?.message ?? error)
          }
        })()
        return true
      }

      /** Drop one recorded fork lineage entry (e.g. when it is known to be wrong). */
      function forgetForkParent(childSessionId) {
        const current = store.getSnapshot()
        const root = current.workspaceRoot
        if (!root || typeof childSessionId !== 'string' || childSessionId === '') return false
        const forkParents = { ...(current.layout?.forkParents ?? {}) }
        if (!Object.hasOwn(forkParents, childSessionId)) return false
        delete forkParents[childSessionId]
        set((state) => ({ ...state, layout: { ...state.layout, forkParents } }))
        void (async () => {
          try {
            await rpc.call('map.forgetForkParent', { workspaceRoot: root, childSessionId }, { timeoutMs: HOST_TIMEOUT_MS })
          } catch (error) {
            console.warn('[dsh-session-mapper] forgetForkParent failed:', error?.message ?? error)
          }
        })()
        return true
      }

      /**
       * Optimistically mark one session as read on this page. `reads` (Host) and
       * `optimisticReads` are merged with max(), so a later stale delta can never
       * bring a cleared dot back until the page is reloaded.
       */
      function markOptimisticRead(sessionId, at) {
        if (typeof sessionId !== 'string' || sessionId === '') return
        const timestamp = readTimestampOf(at) || Date.now()
        set((state) => {
          if (timestamp <= readTimestampOf(state.optimisticReads?.[sessionId])) return state
          return { ...state, optimisticReads: { ...(state.optimisticReads ?? {}), [sessionId]: timestamp } }
        })
      }

      /** Optimistically mark every given session as read (used by 「全部已读」). */
      function markAllOptimisticRead(sessionIds, at) {
        const timestamp = readTimestampOf(at) || Date.now()
        const ids = sessionIds instanceof Set ? [...sessionIds] : Array.isArray(sessionIds) ? sessionIds : Object.keys(sessionIds ?? {})
        set((state) => {
          const next = { ...(state.optimisticReads ?? {}) }
          let changed = false
          for (const sessionId of ids) {
            if (typeof sessionId !== 'string' || sessionId === '') continue
            if (timestamp <= readTimestampOf(next[sessionId])) continue
            next[sessionId] = timestamp
            changed = true
          }
          return changed ? { ...state, optimisticReads: next } : state
        })
      }

      /** Host reads merged with this page's optimistic reads (`max` per session). */
      function effectiveReads() {
        const snapshot = store.getSnapshot()
        return mergeReads(snapshot.reads, snapshot.optimisticReads)
      }

      /**
       * Optimistic manual "mark as unread" (§8A.3 /): the green dot appears
       * immediately; `map.markUnread` is debounced by the read tracker. A newer mark
       * also cancels a page-local clear intent for the same session.
       */
      function markOptimisticManualUnread(sessionId, at) {
        if (typeof sessionId !== 'string' || sessionId === '') return false
        const timestamp = readTimestampOf(at) || Date.now()
        set((state) => {
          const previous = readTimestampOf(state.optimisticManualUnread?.[sessionId])
          const markedAt = Math.max(previous, timestamp)
          const clears = { ...(state.optimisticManualClears ?? {}) }
          delete clears[sessionId]
          if (markedAt <= 0) return state
          return {
            ...state,
            optimisticManualUnread: { ...(state.optimisticManualUnread ?? {}), [sessionId]: markedAt },
            optimisticManualClears: clears,
          }
        })
        return true
      }

      /** Optimistic manual clear (explicit 「标为已读」 / opening the session). */
      function clearOptimisticManualUnread(sessionId, at) {
        if (typeof sessionId !== 'string' || sessionId === '') return false
        const timestamp = readTimestampOf(at) || Date.now()
        set((state) => {
          const marks = { ...(state.optimisticManualUnread ?? {}) }
          delete marks[sessionId]
          const clears = { ...(state.optimisticManualClears ?? {}) }
          clears[sessionId] = Math.max(readTimestampOf(clears[sessionId]), timestamp)
          return { ...state, optimisticManualUnread: marks, optimisticManualClears: clears }
        })
        return true
      }

      /** Optimistic clear of every manual flag (「全部已读」). */
      function clearAllOptimisticManualUnread(at) {
        const timestamp = readTimestampOf(at) || Date.now()
        set((state) => {
          const clears = { ...(state.optimisticManualClears ?? {}) }
          const ids = new Set([
            ...Object.keys(state.manualUnread ?? {}),
            ...Object.keys(state.optimisticManualUnread ?? {}),
            ...Object.keys(clears),
          ])
          for (const sessionId of ids) clears[sessionId] = Math.max(readTimestampOf(clears[sessionId]), timestamp)
          return { ...state, optimisticManualUnread: {}, optimisticManualClears: clears }
        })
      }

      /** Effective manual unread: Host mirror + page-local mark/clear intents. */
      function manualUnreadNow() {
        const snapshot = store.getSnapshot()
        return mergeManualUnread(snapshot.manualUnread, snapshot.optimisticManualUnread, snapshot.optimisticManualClears)
      }

      /**
       * Optimistically insert one saved knowledge doc (UX v2): the placeholder card is
       * replaced by the real node immediately instead of waiting for the next
       * `map.load`. The Host reconciles on the following poll; unknown shapes ignored.
       */
      function addKnowledge(doc) {
        if (!doc || typeof doc.id !== 'string' || doc.id === '') return false
        set((state) => ({
          ...state,
          knowledge: [...state.knowledge.filter((entry) => entry?.id !== doc.id), doc],
        }))
        return true
      }

      /**
       * Patch one knowledge entry in place (title/path/updatedAt) after `knowledge.update`
       * so the map card reflects an edited title immediately, even before the next
       * `map.load` lands (field feedback: the card name stayed stale after saving).
       */
      function patchKnowledgeDoc(patch) {
        if (!patch || typeof patch.id !== 'string' || patch.id === '') return false
        let found = false
        set((state) => ({
          ...state,
          knowledge: state.knowledge.map((entry) => {
            if (entry?.id !== patch.id) return entry
            found = true
            return {
              ...entry,
              ...(typeof patch.title === 'string' && patch.title !== '' ? { title: patch.title } : {}),
              ...(typeof patch.path === 'string' && patch.path !== '' ? { path: patch.path } : {}),
              ...(Number.isFinite(patch.updatedAt) ? { updatedAt: patch.updatedAt } : {}),
            }
          }),
        }))
        return found
      }

      function setOverride(value) {
        override = value ?? null
        cancelPendingSave()
        loadGeneration += 1
        inflight = null
        deltaInFlight = null
        if (override !== null) {
          const workspace = displayedWorkspaceNow()
          const snapshot = normalizeHostSnapshot(override)
          const previous = store.getSnapshot()
          const nextRoot = workspace.item?.path ?? null
          const rootChanged = Boolean(previous.workspaceRoot) && previous.workspaceRoot !== nextRoot
          if (rootChanged) manualUnreadAcked.clear()
          set({
            ...snapshot,
            optimisticReads: rootChanged ? {} : pruneOptimisticReads(snapshot.reads, previous.optimisticReads),
            // optimistic manual-unread intents follow the same root-change rule (§8A);
            // an override snapshot is applied "now", so a newer Host state may clear a
            // local mark (Desktop repro: external 标为已读 must be reflected)
            optimisticManualUnread: rootChanged
              ? {}
              : pruneOptimisticManualUnread(snapshot.manualUnread, previous.optimisticManualUnread, {
                  snapshotAt: Date.now(),
                  acknowledged: ackedManualUnreadNow(),
                }),
            optimisticManualClears: rootChanged
              ? {}
              : pruneOptimisticManualClears(snapshot.manualUnread, previous.optimisticManualClears),
            workspaceRoot: nextRoot,
            workspace: workspace.item ? { key: undefined, root: workspace.item.path, title: workspace.item.title } : undefined,
            loaded: true,
            loading: false,
            error: null,
            loadedAt: Date.now(),
            loadSeq: previous.loadSeq + 1,
          })
        } else {
          set({ ...empty })
        }
        return override !== null
      }

      /**
       * Pin (or clear with `null`) the workspace the map displays. Passing the
       * active workspace's root clears the pin — the map then follows the current
       * session again. The app's active workspace is never changed here: opening a
       * workspace would switch the main panel away from the map, which is exactly
       * the navigation the toolbar switcher exists to avoid.
       */
      function setDisplayRoot(root) {
        const active = activeWorkspaceNow()
        const items = Array.isArray(workspacesSnapshot(ctx).items) ? workspacesSnapshot(ctx).items : []
        const wanted = typeof root === 'string' && root.trim() !== '' ? normPath(root) : ''
        const target = wanted ? items.find((item) => typeof item?.path === 'string' && normPath(item.path) === wanted) : undefined
        const activePath = active.item?.path ? normPath(active.item.path) : ''
        const nextRoot = target && (!activePath || normPath(target.path) !== activePath) ? target.path : null
        const current = store.getSnapshot()
        if ((current.displayRoot ?? null) === nextRoot) return false
        set({ displayRoot: nextRoot })
        void load({ force: true })
        return true
      }

      /**
       * Drop a pinned display root whose workspace no longer exists (deleted/renamed
       * elsewhere) so the map falls back to the active workspace instead of showing
       * an empty/stale view.
       */
      function ensureDisplayRoot() {
        const current = store.getSnapshot()
        if (typeof current.displayRoot !== 'string' || current.displayRoot === '') return false
        const items = Array.isArray(workspacesSnapshot(ctx).items) ? workspacesSnapshot(ctx).items : []
        const wanted = normPath(current.displayRoot)
        if (items.some((item) => typeof item?.path === 'string' && normPath(item.path) === wanted)) return false
        set({ displayRoot: null })
        void load({ force: true })
        return true
      }

      return {
        store,
        getSnapshot: store.getSnapshot,
        load,
        ensureLoaded,
        pollDelta,
        queueSaveNode,
        flushSave,
        setManualParent,
        recordForkParent,
        forgetForkParent,
        addKnowledge,
        patchKnowledgeDoc,
        resetLayout,
        refreshIndex,
        saveViewport,
        setOverride,
        workspaceNow,
        displayedWorkspaceNow,
        setDisplayRoot,
        ensureDisplayRoot,
        markOptimisticRead,
        markAllOptimisticRead,
        effectiveReads,
        markOptimisticManualUnread,
        clearOptimisticManualUnread,
        clearAllOptimisticManualUnread,
        manualUnreadNow,
        confirmOptimisticManualUnread,
      }
    }

    // ---------------------------------------------------------------- 7b. unread tracker + store
    /**
     * Read tracker (docs/usage.md#status-waiting-and-unread): what makes a session "read".
     *
     *  - `uiSession.current` / `retainedBy.mainView` change → optimistic read + RPC;
     *  - `turn/end` while the session is the current one → optimistic read + RPC;
     *  - page start / map open → one idempotent read for the current session.
     *
     * The RPC (`map.markRead`) is debounced by READ_DEBOUNCE_MS, deduplicated per
     * session, retried silently once and never awaits the UI. Local optimistic reads
     * are kept in the map store and merged with `max()` against Host reads.
     */
    function createReadTracker(ctx, deps) {
      const { mapData, rpc } = deps
      const timers = new Map() // sessionId -> debounce timeout
      const requestedAt = new Map() // sessionId -> latest requested `at`
      const sentAt = new Map() // sessionId -> acknowledged `at`
      const clearManualAt = new Map() // sessionId -> at of the latest `clearManual:true` read
      const inFlight = new Set()
      const retryTimers = new Set()
      const pending = new Map() // sessionId -> at (no workspace root known yet)
      // v0.9 manual "mark as unread" RPC queue (§8A.2 /)
      const unreadTimers = new Map() // sessionId -> debounce timeout
      const unreadRequestedAt = new Map() // sessionId -> latest optimistic markedAt
      const unreadSentAt = new Map() // sessionId -> acknowledged markedAt
      const unreadInFlight = new Set()
      const pendingUnread = new Map() // sessionId -> markedAt (no workspace root known yet)
      const seenTurnEnd = new Map() // sessionId -> last observed lastTurnEndAt
      const subscriptions = []
      let disposed = false
      let lastCurrentId
      let allInFlight = null
      let sentAllAt = 0
      let pendingAllAt = 0
      let allRetryTimer = null

      const arm = (callback, delayMs) => {
        const timer = setTimeout(callback, delayMs)
        try {
          timer.unref?.()
        } catch {
          /* browser timer: number without unref */
        }
        return timer
      }
      const service = (name) => {
        try {
          return ctx?.get?.(name)
        } catch {
          return undefined
        }
      }
      const workspaceRootNow = () => {
        const snapshot = mapData.getSnapshot()
        if (snapshot.workspaceRoot) return snapshot.workspaceRoot
        return resolveCurrentWorkspace(sessionsSnapshot(ctx), workspacesSnapshot(ctx), ctx).item?.path
      }
      const currentIdNow = () => currentSessionIdOf(sessionsSnapshot(ctx), ctx)

      /** Flush deferred reads once a workspace root is known (page start race). */
      function flushPending() {
        if (disposed || !workspaceRootNow()) return
        for (const [sessionId, at] of [...pending.entries()]) {
          pending.delete(sessionId)
          // the explicit clear intent is keyed by the request timestamp (§8A.3)
          void flushRead(sessionId, at, 0, clearManualAt.get(sessionId) === at)
        }
        for (const [sessionId, markedAt] of [...pendingUnread.entries()]) {
          pendingUnread.delete(sessionId)
          void flushUnread(sessionId, markedAt, 0)
        }
      }

      async function flushRead(sessionId, at, attempt, clearManual = false) {
        if (disposed) return
        if (at < (requestedAt.get(sessionId) ?? 0)) return // a newer request supersedes this one
        if ((sentAt.get(sessionId) ?? 0) >= at) return
        if (inFlight.has(sessionId)) {
          if (at > (pending.get(sessionId) ?? 0)) pending.set(sessionId, at)
          return
        }
        const root = workspaceRootNow()
        if (!root) {
          if (at > (pending.get(sessionId) ?? 0)) pending.set(sessionId, at)
          return
        }
        // A `clearManual` read is an EXPLICIT read (menu 标为已读 / opening a session /
        // page-load read): it removes the sticky manual flag. The automatic "leave as
        // read" call passes no flag, otherwise a just-marked unread would be wiped the
        // moment the user switches away (§8A.3).
        const clearsManual = clearManual === true || clearManualAt.get(sessionId) === at
        inFlight.add(sessionId)
        try {
          await rpc.call(
            'map.markRead',
            { workspaceRoot: root, sessionId, at, ...(clearsManual ? { clearManual: true } : {}) },
            { timeoutMs: HOST_TIMEOUT_MS },
          )
          if (disposed) return
          if (at > (sentAt.get(sessionId) ?? 0)) sentAt.set(sessionId, at)
        } catch (error) {
          // Unread is cosmetic: never surface a markRead failure, retry exactly once.
          if (!disposed && attempt < 1) {
            const timer = arm(() => {
              retryTimers.delete(timer)
              void flushRead(sessionId, at, attempt + 1, clearsManual)
            }, READ_RETRY_MS)
            retryTimers.add(timer)
          } else {
            console.info('[dsh-session-mapper] map.markRead skipped:', error?.code ?? error?.message ?? error)
          }
        } finally {
          inFlight.delete(sessionId)
        }
      }

      /** Optimistic local read + debounced `map.markRead` (deduplicated per session). */
      function requestMarkRead(sessionId, at, options = {}) {
        if (disposed) return false
        if (typeof sessionId !== 'string' || sessionId === '') return false
        const timestamp = readTimestampOf(at) || Date.now()
        const clearManual = options?.clearManual === true
        if (timestamp > (requestedAt.get(sessionId) ?? 0)) requestedAt.set(sessionId, timestamp)
        if (clearManual) {
          clearManualAt.set(sessionId, Math.max(clearManualAt.get(sessionId) ?? 0, timestamp))
          // explicit read wins over a page-local manual flag immediately
          mapData.clearOptimisticManualUnread(sessionId, timestamp)
          // ...and over a pending "mark as unread" RPC for the same session
          const unreadTimer = unreadTimers.get(sessionId)
          if (unreadTimer) {
            clearTimeout(unreadTimer)
            unreadTimers.delete(sessionId)
          }
        }
        mapData.markOptimisticRead(sessionId, timestamp)
        const existing = timers.get(sessionId)
        if (existing) clearTimeout(existing)
        const timer = arm(() => {
          timers.delete(sessionId)
          void flushRead(sessionId, timestamp, 0, clearManual)
        }, READ_DEBOUNCE_MS)
        timers.set(sessionId, timer)
        return true
      }

      async function flushUnread(sessionId, markedAt, attempt) {
        if (disposed) return
        if (markedAt < (unreadRequestedAt.get(sessionId) ?? 0)) return // a newer mark supersedes this one
        if ((unreadSentAt.get(sessionId) ?? 0) >= markedAt) return
        if (unreadInFlight.has(sessionId)) {
          if (markedAt > (pendingUnread.get(sessionId) ?? 0)) pendingUnread.set(sessionId, markedAt)
          return
        }
        const root = workspaceRootNow()
        if (!root) {
          if (markedAt > (pendingUnread.get(sessionId) ?? 0)) pendingUnread.set(sessionId, markedAt)
          return
        }
        unreadInFlight.add(sessionId)
        try {
          // The Host stamps `manualUnread[sessionId] = now` itself; the client passes no
          // timestamp (§8A.2). Older Hosts (E_NOT_FOUND) are tolerated silently.
          await rpc.call('map.markUnread', { workspaceRoot: root, sessionId }, { timeoutMs: HOST_TIMEOUT_MS })
          if (disposed) return
          if (markedAt > (unreadSentAt.get(sessionId) ?? 0)) unreadSentAt.set(sessionId, markedAt)
          // Acknowledge the write for optimistic-unread reconciliation: a Host snapshot
          // requested BEFORE this ack cannot prove the flag is absent (see
          // pruneOptimisticManualUnread), a snapshot requested after it can.
          mapData.confirmOptimisticManualUnread(sessionId, markedAt)
        } catch (error) {
          // Cosmetic: silent retry exactly once, never surface a markUnread failure.
          if (!disposed && attempt < 1) {
            const timer = arm(() => {
              retryTimers.delete(timer)
              void flushUnread(sessionId, markedAt, attempt + 1)
            }, READ_RETRY_MS)
            retryTimers.add(timer)
          } else {
            console.info('[dsh-session-mapper] map.markUnread skipped:', error?.code ?? error?.message ?? error)
          }
        } finally {
          unreadInFlight.delete(sessionId)
        }
      }

      /**
       * Explicit 「标为未读」 (§8A.3): optimistic green dot + debounced `map.markUnread`.
       * Manual unread may target the CURRENT session (the auto rule excludes it, but a
       * user marking the conversation they are reading must see the dot immediately).
       */
      function requestMarkUnread(sessionId) {
        if (disposed) return false
        if (typeof sessionId !== 'string' || sessionId === '') return false
        const timestamp = Date.now()
        if (timestamp > (unreadRequestedAt.get(sessionId) ?? 0)) unreadRequestedAt.set(sessionId, timestamp)
        mapData.markOptimisticManualUnread(sessionId, timestamp)
        // newest intent wins: cancel a debounced automatic read for this session
        const readTimer = timers.get(sessionId)
        if (readTimer) {
          clearTimeout(readTimer)
          timers.delete(sessionId)
        }
        const existing = unreadTimers.get(sessionId)
        if (existing) clearTimeout(existing)
        const timer = arm(() => {
          unreadTimers.delete(sessionId)
          void flushUnread(sessionId, timestamp, 0)
        }, READ_DEBOUNCE_MS)
        unreadTimers.set(sessionId, timer)
        return true
      }

      /**
       * Mark the current session read; `force` re-runs it on page load / map open.
       *
       * Leaving a session also marks it read **at the leave moment** (docs §4.1): the
       * user has already seen everything rendered before switching. This is what keeps
       * a race-free result when the `turn/end` activity delta for the old session only
       * arrives *after* the switch (A completes while current → switch to B → delta):
       *  - completed before the leave → leave read > turn/end → stays read;
       *  - completes after the leave → leave read < turn/end → correctly unread.
       *
       * Opening a session (or a page-load / map-open force) is an EXPLICIT read, so it
       * passes `clearManual: true` (manual unread is cleared the next time the user
       * opens the session — Slack/Telegram semantics). Leaving a session marks it read
       * WITHOUT `clearManual`, otherwise a just-marked unread would be wiped the
       * moment the user switches away (docs/reference.md).
       */
      function syncCurrent(options = {}) {
        if (disposed) return false
        const sessionId = currentIdNow()
        const previousId = lastCurrentId
        if (typeof sessionId !== 'string' || sessionId === '') {
          // leaving the conversation (or a cold-boot snapshot without a current id):
          // the session we leave counts as read, then forget the anchor so returning
          // to the same session counts as a new read. No clearManual here.
          if (typeof previousId === 'string' && previousId !== '') requestMarkRead(previousId, Date.now())
          lastCurrentId = undefined
          return false
        }
        if (sessionId === previousId) {
          if (options.force === true) {
            // page load / map open: the user is looking at it → explicit read
            requestMarkRead(sessionId, Date.now(), { clearManual: true })
            return true
          }
          if (pending.size > 0 || pendingUnread.size > 0) flushPending()
          return false
        }
        // First `syncCurrent` of the page (previousId undefined) must NOT mark anything
        // as read; only a real switch away from a known session does.
        if (typeof previousId === 'string' && previousId !== '') requestMarkRead(previousId, Date.now())
        lastCurrentId = sessionId
        // opening a session is an explicit read (clears a manual unread flag)
        requestMarkRead(sessionId, Date.now(), { clearManual: true })
        return true
      }

      async function flushAllRead(at, attempt) {
        if (disposed || at <= sentAllAt) return false
        if (allInFlight) return allInFlight
        const root = workspaceRootNow()
        if (!root) {
          pendingAllAt = Math.max(pendingAllAt, at)
          return false
        }
        allInFlight = (async () => {
          try {
            await rpc.call('map.markAllRead', { workspaceRoot: root }, { timeoutMs: HOST_TIMEOUT_MS })
            if (disposed) return false
            sentAllAt = Math.max(sentAllAt, at)
            pendingAllAt = 0
            return true
          } catch (error) {
            if (!disposed && attempt < 1) {
              allRetryTimer = arm(() => {
                allRetryTimer = null
                void flushAllRead(at, attempt + 1)
              }, READ_RETRY_MS)
            } else {
              console.info('[dsh-session-mapper] map.markAllRead skipped:', error?.code ?? error?.message ?? error)
            }
            return false
          } finally {
            allInFlight = null
          }
        })()
        return allInFlight
      }

      /** 「全部已读」: optimistic clear on this page + one Host RPC (retried once). */
      function markAllRead() {
        if (disposed) return false
        const snapshot = mapData.getSnapshot()
        const ids = new Set(Object.keys(snapshot.activity ?? {}))
        for (const row of Object.values(sessionsSnapshot(ctx).byId ?? {})) {
          if (row && typeof row.id === 'string') ids.add(row.id)
        }
        const at = Date.now()
        mapData.markAllOptimisticRead(ids, at)
        // §8A.2: 「全部已读」 clears every manual flag too (Host does the same)
        mapData.clearAllOptimisticManualUnread(at)
        for (const timer of unreadTimers.values()) clearTimeout(timer)
        unreadTimers.clear()
        pendingUnread.clear()
        void flushAllRead(at, 0)
        return true
      }

      /** `turn/end` for the current session keeps it read (it never shows a dot). */
      function detectTurnEnd() {
        if (disposed) return
        const sessionId = typeof lastCurrentId === 'string' ? lastCurrentId : currentIdNow()
        if (typeof sessionId !== 'string' || sessionId === '') return
        const entry = mapData.getSnapshot().activity?.[sessionId]
        if (!entry || typeof entry !== 'object') return
        const at = readTimestampOf(entry.lastTurnEndAt)
        if (at <= 0) return
        const seen = seenTurnEnd.get(sessionId)
        if (seen === undefined) {
          // First observation is the historical last turn (page start): page load's
          // read covers it; only a NEW completed turn needs the write below.
          seenTurnEnd.set(sessionId, at)
          return
        }
        if (at <= seen) return
        seenTurnEnd.set(sessionId, at)
        if (entry.lastTurnEndReason === 'completed') requestMarkRead(sessionId, Math.max(Date.now(), at))
      }

      const start = () => {
        if (disposed) return
        syncCurrent({ force: true })
        const sessionsList = service('sessions')?.list
        if (typeof sessionsList?.subscribe === 'function') subscriptions.push(sessionsList.subscribe(() => syncCurrent()))
        const uiCurrent = service('uiSession')?.current
        if (typeof uiCurrent?.subscribe === 'function') subscriptions.push(uiCurrent.subscribe(() => syncCurrent()))
        subscriptions.push(
          mapData.store.subscribe(() => {
            if (disposed) return
            detectTurnEnd()
            if (!workspaceRootNow()) return
            if (pending.size > 0 || pendingUnread.size > 0) flushPending()
            if (pendingAllAt > sentAllAt) void flushAllRead(pendingAllAt, 0)
          }),
        )
      }

      const dispose = () => {
        disposed = true
        for (const timer of timers.values()) clearTimeout(timer)
        timers.clear()
        for (const timer of unreadTimers.values()) clearTimeout(timer)
        unreadTimers.clear()
        pendingUnread.clear()
        for (const timer of retryTimers) clearTimeout(timer)
        retryTimers.clear()
        if (allRetryTimer) clearTimeout(allRetryTimer)
        allRetryTimer = null
        while (subscriptions.length > 0) {
          const unsubscribe = subscriptions.pop()
          try {
            unsubscribe()
          } catch (error) {
            console.warn('[dsh-session-mapper] unread tracker unsubscribe failed:', error)
          }
        }
      }

      return {
        start,
        dispose,
        requestMarkRead,
        requestMarkUnread,
        markCurrentRead: () => syncCurrent({ force: true }),
        markAllRead,
        syncCurrent,
      }
    }

    /**
     * Unread store for the UI: the pure rule applied to the latest client snapshot +
     * Host map data. Recomputed on sessions / prefs / host-map / uiSession changes.
     * Exposes `compute()` for `__dsm_test.unread()`.
     */
    function createUnreadStore(ctx, deps) {
      const { mapData, prefsStore } = deps
      const store = createStore({ ids: [], count: 0, byId: {}, manualIds: [] })
      const subscriptions = []
      let closed = false
      const service = (name) => {
        try {
          return ctx?.get?.(name)
        } catch {
          return undefined
        }
      }
      const compute = () => {
        const sessions = sessionsSnapshot(ctx)
        const snapshot = mapData.getSnapshot()
        const prefs = prefsStore.getSnapshot()
        const archivedSessionIds = workspacesSnapshot(ctx).archivedSessionIds ?? []
        return computeUnreadSessions({
          sessions: Object.values(sessions.byId ?? {}),
          activity: snapshot.activity,
          reads: mergeReads(snapshot.reads, snapshot.optimisticReads),
          baselineAt: snapshot.unreadBaselineAt,
          currentSessionId: currentSessionIdOf(sessions, ctx),
          showSubagents: prefs.showSubagents === true,
          // The badge must match the dots the user can actually see: hide archived
          // sessions when 「显示归档会话」 is off (5-vs-4 report) and hide subagents
          // unless they are enabled.
          showArchived: prefs.showArchived !== false,
          archivedSessionIds,
          // §8A.3: unread = automatic unread ∪ manualUnread
          manualUnread: mergeManualUnread(snapshot.manualUnread, snapshot.optimisticManualUnread, snapshot.optimisticManualClears),
        })
      }
      const refresh = () => {
        if (closed) return
        const next = compute()
        const previous = store.getSnapshot()
        // Same ids/count and same per-id payload => identical rendering; skipping keeps
        // store identity stable for the React consumers (no render loop). The manual
        // marker is part of the payload so a manual↔automatic flip re-renders.
        if (
          previous.count === next.count &&
          previous.ids.length === next.ids.length &&
          next.ids.every((id, index) => {
            if (previous.ids[index] !== id) return false
            const before = previous.byId?.[id]
            const after = next.byId[id]
            return (
              Boolean(before) &&
              before.lastTurnEndAt === after.lastTurnEndAt &&
              before.readAt === after.readAt &&
              before.markedAt === after.markedAt &&
              Boolean(before.manual) === Boolean(after.manual)
            )
          }) &&
          (previous.manualIds ?? []).length === next.manualIds.length &&
          next.manualIds.every((id, index) => previous.manualIds?.[index] === id)
        ) {
          return
        }
        store.set(next)
      }
      const track = (subscription) => {
        if (typeof subscription === 'function') subscriptions.push(subscription)
      }
      try {
        track(service('sessions')?.list?.subscribe?.(refresh))
        track(service('uiSession')?.current?.subscribe?.(refresh))
        track(mapData.store.subscribe(refresh))
        track(prefsStore.subscribe(refresh))
      } catch (error) {
        console.warn('[dsh-session-mapper] unread store wiring failed:', error)
      }
      refresh()
      return {
        store,
        refresh,
        compute,
        dispose() {
          closed = true
          while (subscriptions.length > 0) {
            const unsubscribe = subscriptions.pop()
            try {
              unsubscribe()
            } catch {
              /* ignore */
            }
          }
        },
      }
    }

    /**
     * Background unread sync (map panel closed): the sidebar badge and tree dots must
     * update after a background turn finishes, so a session leaving `running` triggers
     * a throttled `map.load`/`map.delta`; a slow interval is the backstop. The map
     * panel polls itself while visible, so the backstop is skipped then.
     *
     * Page-refresh fix (2026-11-09, isolated verification repro): on a cold page start the
     * sessions/workspaces snapshots are often still EMPTY when this service starts,
     * so the old `if (rootNow()) schedule()` skipped priming forever — `manualUnread` /
     * `reads` / `activity` stayed unloaded until the full-screen map was opened (F5
     * lost manual unread). Priming is now unconditional: it waits (retry timer +
     * sessions/workspaces/map-store subscriptions) for the workspace root to appear,
     * hydrates ONCE, and never repeats on success.
     */
    function createUnreadSync(ctx, deps) {
      const { mapData } = deps
      const RUNNING_END_DEBOUNCE_MS = 400
      // Retry cadence while the client snapshots are not ready yet (cold page start).
      const PRIME_RETRY_MS = 250
      let disposed = false
      let timer = null
      let primeRetryTimer = null
      let inflight = null
      let interval = null
      // Set after the first successful sidecar hydrate; stops the prime retry loop.
      let primed = false
      const subscriptions = []
      const runningBefore = new Map()
      const rootNow = () => {
        try {
          return resolveCurrentWorkspace(sessionsSnapshot(ctx), workspacesSnapshot(ctx), ctx).item?.path
        } catch {
          return undefined
        }
      }
      const mapPanelActive = () => {
        try {
          return ctx?.layout?.panelInfo?.getSnapshot?.()?.activePanelId === PANEL_ID
        } catch {
          return false
        }
      }
      const arm = (callback, delayMs) => {
        const handle = setTimeout(callback, delayMs)
        try {
          handle.unref?.()
        } catch {
          /* browser timer */
        }
        return handle
      }
      const clearPrimeRetry = () => {
        if (!primeRetryTimer) return
        clearTimeout(primeRetryTimer)
        primeRetryTimer = null
      }
      /** Hydrate the Host sidecar (map.load + one delta); safe to call repeatedly. */
      const refresh = async () => {
        if (disposed || !rootNow()) return undefined
        if (inflight) return inflight
        inflight = (async () => {
          try {
            await mapData.ensureLoaded()
            if (disposed) return
            // A load with no workspace snapshot resolves "loaded" with a null root:
            // that must NOT count as primed, otherwise the retry loop stops early.
            const snapshot = mapData.getSnapshot()
            if (rootNow() && !snapshot.errorCode) {
              primed = true
              clearPrimeRetry()
            }
            await mapData.pollDelta()
          } catch (error) {
            console.info('[dsh-session-mapper] unread sync skipped:', error?.code ?? error?.message ?? error)
          } finally {
            inflight = null
          }
        })()
        return inflight
      }
      const schedule = () => {
        if (disposed) return
        if (timer) clearTimeout(timer)
        timer = arm(() => {
          timer = null
          void refresh()
        }, RUNNING_END_DEBOUNCE_MS)
      }
      /**
       * One-shot page-start prime: if the workspace root is not resolvable yet, keep
       * retrying on a cheap timer (woken immediately by the store subscriptions) until
       * it is, then hydrate once. No-op after a successful prime.
       */
      const schedulePrime = (delayMs = 0) => {
        if (disposed || primed) return
        if (primeRetryTimer) clearTimeout(primeRetryTimer)
        primeRetryTimer = arm(() => {
          primeRetryTimer = null
          if (disposed || primed) return
          if (!rootNow()) {
            schedulePrime(PRIME_RETRY_MS)
            return
          }
          void refresh()
        }, delayMs)
      }
      const subscribe = (target, handler) => {
        if (typeof target?.subscribe !== 'function') return
        try {
          const unsubscribe = target.subscribe(handler)
          if (typeof unsubscribe === 'function') subscriptions.push(unsubscribe)
        } catch (error) {
          console.warn('[dsh-session-mapper] unread sync subscribe failed:', error)
        }
      }
      const onHostStore = () => {
        if (disposed || primed) return
        const snapshot = mapData.getSnapshot()
        if (snapshot.loaded && snapshot.workspaceRoot && !snapshot.errorCode) {
          primed = true
          clearPrimeRetry()
        }
      }
      const onSessions = () => {
        if (disposed) return
        let ended = false
        for (const row of Object.values(sessionsSnapshot(ctx).byId ?? {})) {
          if (!row || typeof row.id !== 'string') continue
          const before = runningBefore.get(row.id) === true
          const running = row.running === true
          if (before && !running) ended = true
          runningBefore.set(row.id, running)
        }
        if (ended) schedule()
        // A cold-start session snapshot resolving is the usual "workspace is ready now"
        // signal → wake the prime immediately instead of waiting for the retry timer.
        if (!primed) schedulePrime(0)
      }
      const onWorkspaces = () => {
        if (!disposed && !primed) schedulePrime(0)
      }
      const start = () => {
        if (disposed) return
        subscribe(ctx?.get?.('sessions')?.list, onSessions)
        subscribe(ctx?.get?.('workspaces')?.list, onWorkspaces)
        subscribe(mapData.store, onHostStore)
        // Unconditional page-start prime (fixes F5 losing manualUnread when the map
        // panel is never opened; see the function doc).
        schedulePrime(0)
        interval = setInterval(() => {
          if (disposed) return
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          if (!rootNow()) {
            schedulePrime(0)
            return
          }
          if (!primed) {
            void refresh()
            return
          }
          if (mapPanelActive()) return
          void mapData.pollDelta()
        }, UNREAD_SYNC_INTERVAL_MS)
        try {
          interval.unref?.()
        } catch {
          /* browser timer */
        }
      }
      return {
        start,
        dispose() {
          disposed = true
          if (timer) clearTimeout(timer)
          timer = null
          clearPrimeRetry()
          if (interval) clearInterval(interval)
          interval = null
          while (subscriptions.length > 0) {
            const unsubscribe = subscriptions.pop()
            try {
              unsubscribe()
            } catch {
              /* ignore */
            }
          }
        },
      }
    }

    // ---------------------------------------------------------------- 7c. knowledge UX v2 stores
    /**
     * Client-only placeholder generations (see docs/usage.md#knowledge).
     * Memory only: a page reload drops the placeholder (the Host keeps the draft for
     * 5 minutes) — the same limitation the spec documents.
     */
    function createPendingKnowledgeStore() {
      const store = createStore({ items: [] })
      const list = () => store.getSnapshot().items
      return {
        store,
        list,
        get(draftId) {
          return list().find((entry) => entry.draftId === draftId)
        },
        add(pending) {
          if (!pending || typeof pending.draftId !== 'string' || pending.draftId === '') return false
          store.set((state) => ({
            ...state,
            items: [...state.items.filter((entry) => entry.draftId !== pending.draftId), pending],
          }))
          return true
        },
        remove(draftId) {
          store.set((state) => {
            const items = state.items.filter((entry) => entry.draftId !== draftId)
            return items.length === state.items.length ? state : { ...state, items }
          })
        },
        clear() {
          store.set((state) => (state.items.length === 0 ? state : { ...state, items: [] }))
        },
      }
    }

    function readKnowledgeUnreadStorage(workspaceKey) {
      try {
        const raw = localStorage.getItem(knowledgeUnreadStorageKey(workspaceKey))
        if (!raw) return {}
        return normalizeKnowledgeUnread(JSON.parse(raw))
      } catch {
        return {}
      }
    }

    function writeKnowledgeUnreadStorage(workspaceKey, value) {
      try {
        const byId = normalizeKnowledgeUnread(value)
        if (Object.keys(byId).length === 0) localStorage.removeItem(knowledgeUnreadStorageKey(workspaceKey))
        else localStorage.setItem(knowledgeUnreadStorageKey(workspaceKey), JSON.stringify(byId))
        return true
      } catch {
        return false
      }
    }

    /**
     * Knowledge read/unread store (spec §3/§4): `localStorage` keyed by Host
     * `workspaceKey`, reactive for the map cards. Deliberately separate from the
     * session unread store — knowledge unreadness never reaches the sidebar badge or
     * the session unread filter.
     */
    function createKnowledgeUnreadStore(ctx, deps) {
      const { mapData } = deps
      const store = createStore({ workspaceKey: undefined, workspaceRoot: undefined, ids: [], count: 0, byId: {} })
      let disposed = false
      let unsubscribe = null
      const stateNow = () => mapData.getSnapshot()
      const workspaceRootNow = () => {
        const root = stateNow().workspaceRoot
        return typeof root === 'string' && root !== '' ? root : undefined
      }
      const workspaceKeyNow = () => {
        const snapshot = stateNow()
        if (typeof snapshot.workspaceKey === 'string' && snapshot.workspaceKey !== '') return snapshot.workspaceKey
        const root = typeof snapshot.workspaceRoot === 'string' ? snapshot.workspaceRoot : ''
        return root !== '' ? `root-${hashString(normPath(root))}` : undefined
      }
      /** Replace state from localStorage for the current workspace key. */
      const publish = (carry) => {
        if (disposed) return
        const workspaceKey = workspaceKeyNow()
        const workspaceRoot = workspaceRootNow()
        const stored = readKnowledgeUnreadStorage(workspaceKey)
        // A generation can finish before the Host workspaceKey is known (page start):
        // carry those page-local entries over when the real key appears, otherwise the
        // green dot would silently disappear on the first map.load.
        const carried = normalizeKnowledgeUnread(carry)
        const merged = Object.keys(carried).length > 0 ? { ...stored, ...carried } : stored
        if (Object.keys(carried).length > 0) writeKnowledgeUnreadStorage(workspaceKey, merged)
        store.set({ workspaceKey, workspaceRoot, ...knowledgeUnreadEntries(merged) })
      }
      const sync = () => {
        if (disposed) return
        const current = store.getSnapshot()
        const nextKey = workspaceKeyNow()
        if (current.workspaceKey === nextKey) return
        const sameWorkspace = normPath(current.workspaceRoot) === normPath(workspaceRootNow())
        const carry = current.workspaceKey === undefined || sameWorkspace ? current.byId : undefined
        publish(carry)
      }
      const commit = (byId) => {
        writeKnowledgeUnreadStorage(workspaceKeyNow(), byId)
        store.set({ workspaceKey: workspaceKeyNow(), workspaceRoot: workspaceRootNow(), ...knowledgeUnreadEntries(byId) })
      }
      try {
        unsubscribe = mapData.store.subscribe(sync)
      } catch {
        unsubscribe = null
      }
      const api = {
        store,
        getSnapshot: store.getSnapshot,
        workspaceKey: workspaceKeyNow,
        /** Mark one knowledge entry unread (generated and not opened yet). */
        mark(id, at) {
          if (disposed || typeof id !== 'string' || id === '') return false
          commit(setKnowledgeUnread(store.getSnapshot().byId, id, at))
          return true
        },
        /** Opening/reading an entry clears its green dot. */
        clear(id) {
          if (typeof id !== 'string' || id === '') return false
          const current = store.getSnapshot().byId
          if (!(id in current)) return false
          commit(clearKnowledgeUnread(current, id))
          return true
        },
        sync,
        refresh: publish,
        dispose() {
          disposed = true
          if (typeof unsubscribe === 'function') {
            try {
              unsubscribe()
            } catch {
              /* ignore */
            }
            unsubscribe = null
          }
        },
      }
      publish()
      return api
    }

    /** Knowledge directory name from Host settings (falls back to the default). */
    function knowledgeDirNameOf(deps) {
      const settings = deps?.mapData?.getSnapshot?.()?.settings ?? {}
      const name = settings.knowledgeDir ?? settings.knowledge?.dir ?? settings.knowledgeDirName
      return typeof name === 'string' && name.trim() !== '' ? name.trim() : DEFAULT_KNOWLEDGE_DIR
    }

    /**
     * Native chat `.md` link → knowledge adoption (spec §5). Capturing `contextmenu`
     * listener: only links that resolve to a Markdown file are intercepted; every
     * other right-click keeps its native behaviour (no preventDefault). Registered in
     * `apply` and removed on dispose.
     */
    function createNativeLinkAdoption(ctx, deps) {
      let listening = false
      const handler = (event) => {
        try {
          const hit = resolveNativeFileLink(event?.target)
          if (!hit || !isMarkdownPath(hit.path)) return
          const target = event.target
          // never hijack right-clicks inside our own plugin UI
          if (
            target &&
            typeof target.closest === 'function' &&
            target.closest('[data-dsm-panel],[data-dsm-card],[data-dsm-tree],.dsm-modal,.dsm-menu,.dsm-toast')
          ) {
            return
          }
          // Only chat-body file links qualify (DSH UI behavior): tool-call path chips and
          // other native surfaces keep their own right-click behaviour.
          if (target && typeof target.closest === 'function') {
            if (target.closest('[data-chat-flow]') === null) return
            if (target.closest('[data-chat-call-id]') !== null) return
          }
          event.preventDefault?.()
          event.stopPropagation?.()
          deps.ui.openMenu({
            kind: 'adopt-knowledge',
            x: event.clientX ?? 0,
            y: event.clientY ?? 0,
            items: [
              {
                id: 'adopt-knowledge',
                label: deps.t('adoptKnowledge'),
                onSelect: () => {
                  void deps.actions.adoptKnowledge({ path: hit.path, sessionId: hit.sessionId })
                },
              },
            ],
          })
        } catch (error) {
          console.warn('[dsh-session-mapper] native md link context menu failed:', error)
        }
      }
      return {
        start() {
          if (listening) return () => {}
          try {
            document.addEventListener('contextmenu', handler, true)
          } catch {
            return () => {}
          }
          listening = true
          return () => {
            if (!listening) return
            listening = false
            try {
              document.removeEventListener('contextmenu', handler, true)
            } catch {
              /* ignore */
            }
          }
        },
      }
    }

    // ---------------------------------------------------------------- 8. styles
    const CSS = `
.dsm-entry-icon{display:block}
/* Sidebar entry unread badge (docs/reference.md): the icon container carries the count,
   the badge itself is a small error-coloured pill in the top-right corner. */
.dsm-entry-wrap{position:relative;display:inline-flex;align-items:center;justify-content:center}
.dsm-entry-badge{position:absolute;top:-5px;right:-7px;min-width:15px;height:15px;padding:0 4px;border-radius:8px;background:var(--dsw-alias-state-error,#e5484d);color:#fff;font-size:9.5px;line-height:15px;text-align:center;font-weight:600;pointer-events:none;box-sizing:border-box;box-shadow:0 0 0 1.5px var(--dsw-alias-bg-layer-1,#fff)}
/* Unread is now expressed by the merged status indicator (: green "已完成"
   dot) — the red dot visuals are gone, only the data-dsm-unread semantics stay. */
.dsm-unread-summary{color:var(--dsw-alias-state-error,#e5484d);font-weight:600}
.dsm-btn{border:1px solid var(--dsw-alias-border-l2,#d6dae1);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1f2329);border-radius:7px;padding:3px 9px;font-size:12px;line-height:18px;cursor:pointer;font-family:inherit;white-space:nowrap}
.dsm-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.045))}
.dsm-btn:active{background:var(--dsw-alias-interactive-bg-active,rgba(0,0,0,.08))}
.dsm-btn:disabled{opacity:.45;cursor:default}
.dsm-btn.is-primary{border-color:var(--dsw-alias-brand-primary,#247bbf);color:var(--dsw-alias-brand-primary,#247bbf)}
.dsm-btn.is-danger{border-color:var(--dsw-alias-state-error-primary,#d03050);color:var(--dsw-alias-state-error-primary,#d03050)}
.dsm-ghost{border:none;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);border-radius:6px;padding:3px 7px;font-size:12px;cursor:pointer;font-family:inherit;line-height:18px}
.dsm-ghost:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.045));color:var(--dsw-alias-label-primary,#1f2329)}
.dsm-icon-btn{border:none;background:transparent;color:var(--dsw-alias-label-tertiary,#9aa4b2);border-radius:6px;width:22px;height:22px;line-height:20px;padding:0;cursor:pointer;font-size:13px;font-family:inherit}
.dsm-icon-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.045));color:var(--dsw-alias-label-primary,#1f2329)}

/* ---------------- persistent sidebar-mode toggle (sidebar.footer.action) ---------------- */
.dsm-footer-toggle{display:inline-flex;align-items:center;justify-content:flex-start;gap:6px;height:28px;min-width:28px;max-width:100%;box-sizing:border-box;padding:0 8px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);cursor:pointer;font-family:inherit;font-size:12px;line-height:20px;flex:none}
.dsm-footer-toggle:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.045));color:var(--dsw-alias-label-primary,#1f2329)}
.dsm-footer-toggle:active{background:var(--dsw-alias-interactive-bg-active,rgba(0,0,0,.08))}
.dsm-footer-toggle:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#247bbf));outline-offset:-2px}
.dsm-footer-toggle.is-icon-only{width:28px;padding:0;justify-content:center}
.dsm-footer-toggle-glyph{flex:none;font-size:13px;line-height:1}
.dsm-footer-toggle-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

/* ---------------- sidebar tree ---------------- */
.dsm-tree{display:flex;flex-direction:column;min-height:0;height:100%;font-size:13px;color:var(--dsw-alias-label-primary,#1f2329);box-sizing:border-box}
.dsm-tree-head{display:flex;align-items:center;gap:8px;padding:8px 10px 6px;flex:none}
.dsm-tree-title{font-weight:600;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280);flex:1;letter-spacing:.02em}
.dsm-tree-unread{flex:none;font-size:10.5px;font-weight:600;color:var(--dsw-alias-state-error,#e5484d)}
.dsm-tree-actions{display:flex;gap:4px;flex:none}
.dsm-tree-actions .dsm-btn{padding:2px 7px;font-size:11px}
.dsm-tree-hint{margin:0 10px 6px;padding:7px 9px;border-radius:7px;background:var(--dsw-alias-bg-layer-2,#f6f8fb);color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px;line-height:1.5;flex:none;position:relative}
.dsm-tree-hint-title{font-weight:600;color:var(--dsw-alias-label-primary,#1f2329);margin-bottom:2px}
.dsm-tree-hint-close{position:absolute;right:6px;top:5px}
.dsm-tree-body{flex:1;overflow:auto;padding:2px 6px 12px;min-height:0}
.dsm-tree-group{display:flex;flex-direction:column;gap:1px}
/* Two-level tree geometry (level 1 = current + siblings at 14px, level 2 = children
   at 28px): every current-layer row is wrapped by a .dsm-tree-item that owns the
   vertical rail (::before, left:-9px = the block rail column). A non-last item's rail
   runs through its whole item, so it keeps going past the current row's nested
   children block to any following sibling, while the LAST item draws only the
   incoming 28px segment on its row and stops at the row centre (no trailing line).
   The children block hangs directly under the current row and draws its own rail. */
.dsm-tree-block{position:relative;padding-left:14px}
.dsm-tree-block.is-children{padding-left:14px}
/* Structural rail mirror at container level (same 1px column as the drawn item rails;
   transparent for the current level — the visible rail lives on the items — and real
   for the children level, whose block owns the depth-2 rail). */
.dsm-tree-block::before{content:"";position:absolute;left:5px;top:0;bottom:14px;border-left:1px solid transparent;pointer-events:none}
.dsm-tree-block.is-children::before{border-left-color:var(--dsw-alias-border-l2,#e3e7ee)}
.dsm-tree-rows{display:flex;flex-direction:column;gap:1px}
.dsm-tree-item{position:relative;display:flex;flex-direction:column;gap:1px;min-width:0}
.dsm-tree-item:not(:last-child)::before{content:"";position:absolute;left:-9px;top:0;bottom:-1px;border-left:1px solid var(--dsw-alias-border-l2,#e3e7ee);pointer-events:none}
.dsm-tree-item:last-child > .dsm-row::after{content:"";position:absolute;left:-9px;top:0;bottom:50%;border-left:1px solid var(--dsw-alias-border-l2,#e3e7ee);pointer-events:none}
.dsm-tree-item > .dsm-row::before{content:"";position:absolute;left:-9px;top:50%;width:9px;margin-top:-.5px;border-top:1px solid var(--dsw-alias-border-l2,#e3e7ee);pointer-events:none}
.dsm-tree-rows > .dsm-row::before{content:"";position:absolute;left:-9px;top:50%;width:9px;margin-top:-.5px;border-top:1px solid var(--dsw-alias-border-l2,#e3e7ee);pointer-events:none}
.dsm-tree-empty{padding:3px 8px 3px 14px;color:var(--dsw-alias-label-tertiary,#9aa4b2);font-size:11.5px;line-height:1.5}
.dsm-tree-more{margin-top:1px}
.dsm-tree-more.is-siblings-more{margin-left:14px}
.dsm-tree-more.is-children-more{margin-left:14px}
.dsm-section{margin:9px 4px 3px;font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa4b2);display:flex;align-items:center;gap:6px}
.dsm-row{display:flex;align-items:center;gap:6px;padding:5px 8px;border-radius:7px;cursor:pointer;user-select:none;position:relative;min-width:0}
.dsm-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.045))}
/* Current session highlight (user-tuned 2026-10-27): the BIG row box is a light,
   more transparent DeepSeek-blue tint; its 1px frame is a faint translucent blue;
   the small 「当前」 badge is the SOLID DeepSeek blue so it reads darker/stronger
   than the box. Dark theme keeps the same relative contrast with its own palette. */
.dsm-row.is-current{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 9%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 28%,transparent);color:inherit}
.dsm-row.is-current .dsm-row-title{color:inherit}
/* The leading dot is a STATUS indicator, not a selection indicator: it stays the
   original grey (idle) / green (AI running) in every row — including the current
   row — and must not be recoloured by the current-session highlight. */
.dsm-row.is-current .dsm-count-badge{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 14%,transparent);color:var(--dsw-alias-state-business-primary,#4176e6)}
.dsm-row.is-current .dsm-badge{color:var(--dsw-alias-state-business-primary,#4176e6)}
.dsm-row.is-current .dsm-tag-current{background:var(--dsw-alias-state-business-primary,#4176e6);color:#fff}
body[data-ds-dark-theme] .dsm-row.is-current{background:color-mix(in srgb,var(--dsw-static-deepseek-400,#7aaaff) 16%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-static-deepseek-400,#7aaaff) 32%,transparent)}
body[data-ds-dark-theme] .dsm-row.is-current .dsm-count-badge{background:color-mix(in srgb,var(--dsw-static-deepseek-400,#7aaaff) 20%,transparent);color:var(--dsw-static-deepseek-300,#b7c8fe)}
body[data-ds-dark-theme] .dsm-row.is-current .dsm-tag-current{background:var(--dsw-static-deepseek-500,#4176e6);color:#fff}
.dsm-row.is-muted{opacity:.62}
.dsm-row.is-root{cursor:default;color:var(--dsw-alias-label-secondary,#6b7280)}
.dsm-row.is-root:hover{background:transparent}
.dsm-row-title{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dsm-row-meta{display:flex;align-items:center;gap:5px;flex:none}
/* Status indicator = DSH native StateDot language: 14px spinner while the
   AI runs, 10px currentcolor dot for warning (waiting for approval / plan review /
   answer) and done (待读), nothing for idle. A fixed 14px leading slot keeps the title
   from shifting when the state changes (both tree rows and map card heads use it). */
.dsm-status-slot{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;flex:0 0 auto;color:var(--dsw-alias-state-idle-primary,#d4d4d4)}
.dsm-status-spinner{display:block;flex:0 0 auto;color:var(--dsw-alias-label-tertiary,#9aa4b2)}
.dsm-status-spinner .dsm-status-motion{transform-origin:center;animation:dsm-status-spin 1.5s linear infinite}
.dsm-status-spinner circle{fill:none;stroke:currentcolor;stroke-width:2;stroke-linecap:round}
.dsm-status-spinner .dsm-status-track{opacity:.25}
.dsm-status-spinner .dsm-status-arc{stroke-dasharray:12,150;animation:dsm-status-dash 1.5s ease-in-out infinite}
@keyframes dsm-status-spin{100%{rotate:360deg}}
@keyframes dsm-status-dash{0%{stroke-dasharray:12,150;stroke-dashoffset:0}50%{stroke-dasharray:24,150;stroke-dashoffset:-6}100%{stroke-dasharray:12,150;stroke-dashoffset:0}}
@media (prefers-reduced-motion:reduce){.dsm-status-spinner .dsm-status-motion{animation:none}.dsm-status-spinner .dsm-status-arc{animation:none;stroke-dasharray:18,150;stroke-dashoffset:-3}}
.dsm-status-dot{position:relative;display:inline-block;flex:0 0 auto;width:10px;height:10px}
.dsm-status-dot::after{content:"";position:absolute;inset:20%;border-radius:50%;background:currentcolor}
.dsm-status-dot.is-done{color:var(--dsw-alias-state-success-primary,#2f9e63)}
.dsm-status-dot.is-warning{color:var(--dsw-alias-state-warn-primary,#f59e0b)}
/* Legacy neutral grey idle dot for the sidebar tree only (field feedback): 6px solid
   --dsw-alias-label-tertiary, centred in the same 14px slot; NOT a data-dsm-status
   value. Map cards keep the native idle-hidden behaviour (no dot). */
.dsm-status-dot.is-idle{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#a5acb8);color:var(--dsw-alias-label-tertiary,#a5acb8)}
.dsm-status-dot.is-idle::after{display:none}
.dsm-badge{font-size:10px;color:var(--dsw-alias-label-tertiary,#a5acb8);flex:none}
.dsm-count-badge{font-size:10px;padding:0 5px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,#eef1f6);color:var(--dsw-alias-label-secondary,#6b7280);flex:none}
.dsm-tag-current{font-size:10px;padding:0 5px;border-radius:8px;background:var(--dsw-alias-state-business-primary,#4176e6);color:#fff;flex:none}
.dsm-empty{padding:18px 12px;color:var(--dsw-alias-label-secondary,#6b7280);font-size:12px;line-height:1.6}
.dsm-tree-foot{flex:none;padding:8px 10px;border-top:1px solid var(--dsw-alias-border-l1,#eef1f6);color:var(--dsw-alias-label-tertiary,#9aa4b2);font-size:10.5px;display:flex;align-items:center;gap:6px}
.dsm-tree-foot span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

/* ---------------- map page ---------------- */
.dsm-map{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1f2329);font-size:13px;box-sizing:border-box}
.dsm-map-toolbar{display:flex;align-items:center;gap:10px 12px;padding:8px 14px;border-bottom:1px solid var(--dsw-alias-border-l1,#eef1f6);flex:none;flex-wrap:wrap}
.dsm-toolbar-group{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:nowrap}
.dsm-toolbar-group:first-child{flex:1 1 0%;min-width:0}
.dsm-toolbar-group.is-end{flex:0 0 auto;margin-left:0}
.dsm-map-head{display:flex;align-items:center;gap:10px;min-width:0;flex:0 1 auto}
.dsm-map-title{font-weight:600;font-size:14px;line-height:1.2;white-space:nowrap;letter-spacing:.2px}
.dsm-workspace-row{display:flex;align-items:center;gap:6px;min-width:0;flex:0 1 auto}
.dsm-map-toolbar .dsm-map-select,
.dsm-map-toolbar .dsm-map-search,
.dsm-map-toolbar .dsm-workspace-select{height:30px;box-sizing:border-box;padding:4px 8px;line-height:20px}
.dsm-workspace-select{max-width:250px;min-width:130px;font-weight:500;text-overflow:ellipsis}
.dsm-workspace-follow{height:30px;box-sizing:border-box;display:inline-flex;align-items:center;font-size:11px;padding:0 9px;white-space:nowrap;flex:0 0 auto}
/* custom workspace dropdown: the active workspace gets a translucent light-blue row */
.dsm-workspace-picker{position:relative;min-width:0;max-width:250px}
.dsm-map-toolbar .dsm-workspace-select{display:inline-flex;align-items:center;justify-content:space-between;gap:8px;min-width:130px;max-width:250px;text-align:left;cursor:pointer;font:inherit;font-size:12px}
.dsm-map-toolbar .dsm-workspace-select:disabled{cursor:default;opacity:.7}
.dsm-workspace-value{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dsm-workspace-caret{flex:none;font-size:10px;line-height:1;opacity:.75;color:var(--dsw-alias-label-tertiary,#9aa4b2)}
.dsm-workspace-menu{position:absolute;left:0;top:calc(100% + 6px);z-index:80;display:flex;flex-direction:column;gap:1px;min-width:100%;width:max-content;max-width:320px;max-height:320px;overflow:auto;padding:4px;border:1px solid var(--dsw-alias-border-l2,#d6dae1);border-radius:10px;background:var(--dsw-alias-bg-layer-1,#fff);box-shadow:0 10px 30px rgba(15,23,42,.16)}
.dsm-workspace-option{display:flex;align-items:center;gap:8px;width:100%;padding:7px 9px;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary,#1f2329);font-family:inherit;font-size:12px;line-height:18px;text-align:left;cursor:pointer;white-space:nowrap}
.dsm-workspace-option:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05))}
/* translucent blue = the workspace currently SHOWN in the map (replaces the old ✓) */
.dsm-workspace-option.is-displayed{background:rgba(36,123,191,.14);font-weight:600}
.dsm-workspace-option.is-displayed:hover{background:rgba(36,123,191,.2)}
.dsm-workspace-option-title{overflow:hidden;text-overflow:ellipsis;min-width:0;flex:1 1 auto}
/* 「N 条未读」: deliberately reuses the sidebar tree unread text style. */
.dsm-workspace-unread{margin-left:0;flex:none;font-size:10.5px;font-weight:600;color:var(--dsw-alias-state-error,#e5484d);white-space:nowrap}
/* 「当前会话」pill = the workspace that owns the current session (unchanged behaviour) */
.dsm-workspace-current-tag{margin-left:auto;flex:none;padding:2px 6px;border-radius:999px;font-size:10px;line-height:1;color:var(--dsw-alias-brand-primary,#247bbf);background:rgba(36,123,191,.12);white-space:nowrap}
.dsm-map-toolbar .dsm-btn{height:30px;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;padding:0 9px;flex:0 0 auto}
.dsm-map-toolbar .dsm-btn.dsm-icon-btn{width:30px;padding:0}
.dsm-map-sub{color:var(--dsw-alias-label-tertiary,#9aa4b2);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-map-search{flex:1 1 120px;min-width:120px;max-width:360px;border:1px solid var(--dsw-alias-border-l2,#d6dae1);border-radius:8px;font-size:12px;background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font-family:inherit;outline:none}
.dsm-map-search:focus{border-color:var(--dsw-alias-brand-primary,#247bbf)}
.dsm-map-select{border:1px solid var(--dsw-alias-border-l2,#d6dae1);border-radius:8px;font-size:12px;background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font-family:inherit;outline:none}
.dsm-map-spacer{flex:1}
@media (max-width: 1180px){.dsm-map-head .dsm-map-title{display:none}}
.dsm-map-canvas{position:relative;flex:1;min-height:0;overflow:hidden;background:radial-gradient(circle at 1px 1px,var(--dsw-alias-border-l1,#eef1f6) 1px,transparent 0) 0 0/24px 24px;cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none}
.dsm-map-canvas.is-panning{cursor:grabbing}
.dsm-map-edges{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}
.dsm-world{position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform}
/* Overview LOD status spinner overlay: AI-running sessions keep the native
   14px .dsm-status-spinner (same SVG + dsm-status-spin animation as the tree)
   above the canvas. left/top are screen-space dot centres refreshed on every draw
   (pan/zoom/status change); the layer is empty in card mode. */
.dsm-overview-spinners{position:absolute;inset:0;pointer-events:none;z-index:2}
.dsm-overview-spinner{position:absolute;left:0;top:0;display:inline-flex;align-items:center;justify-content:center;pointer-events:none;color:var(--dsw-alias-label-tertiary,#81858c);transform:translate(-50%,-50%)}
.dsm-overview-spinner.is-archived{opacity:.55}
.dsm-card{position:absolute;width:${CARD_W}px;min-height:84px;box-sizing:border-box;padding:9px 11px;border-radius:9px;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l2,#e3e7ee);box-shadow:0 1px 2px rgba(20,30,50,.07);cursor:pointer;user-select:none;transition:box-shadow .12s ease,border-color .12s ease}
.dsm-card:hover{border-color:var(--dsw-alias-border-l3,#c8cfda);box-shadow:0 4px 12px rgba(20,30,50,.1)}
.dsm-card[data-selected="true"]{box-shadow:0 0 0 2px var(--dsw-alias-state-business-primary,#4176e6),0 4px 12px rgba(65,118,230,.22)}
.dsm-card[data-current="true"]{border-color:var(--dsw-alias-state-business-primary,#4176e6)}
.dsm-card[data-archived="true"]{opacity:.62;filter:saturate(.7)}
.dsm-card[data-collapsed="true"]{border-style:dashed}
.dsm-card[data-match="true"]{box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-warn-primary,#b07a1f) 55%,transparent)}
/* Unread session card (v0.7): the 10px 「已完成/待读」 dot alone is easy to miss on the
   full map, so the whole card gets a translucent green wash (same success token as the
   dot and the sidebar tree). Cards only exist above OVERVIEW_ZOOM, so the dot LOD keeps
   its plain green dot untouched. Duplicated to keep the template literal readable. */
.dsm-card[data-dsm-unread="1"]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#22c55e) 14%,var(--dsw-alias-bg-layer-1,#fff));border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#22c55e) 42%,var(--dsw-alias-border-l2,#e3e7ee))}
.dsm-card[data-dsm-unread="1"]:hover{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#22c55e) 62%,var(--dsw-alias-border-l2,#e3e7ee));box-shadow:0 4px 12px color-mix(in srgb,var(--dsw-alias-state-success-primary,#22c55e) 20%,transparent)}
.dsm-card[data-dsm-unread="1"] .dsm-card-kind{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#22c55e) 16%,transparent);color:var(--dsw-alias-state-success-primary,#22c55e)}
.dsm-card.is-knowledge{min-height:92px;border-left:3px solid var(--dsw-alias-state-success-primary,#2f9e63)}
.dsm-card.is-knowledge[data-dsm-pending="1"]{border-style:dashed;border-left-color:var(--dsw-alias-label-tertiary,#9aa4b2);opacity:.94}
.dsm-card.is-knowledge[data-dsm-pending="1"] .dsm-card-kind{background:var(--dsw-alias-bg-layer-2,#f2f4f7);color:var(--dsw-alias-label-secondary,#6b7280)}
.dsm-card.is-knowledge[data-dsm-state="unread"] .dsm-card-title{font-weight:700}
.dsm-card.is-knowledge .dsm-card-kind{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#2f9e63) 13%,transparent);color:var(--dsw-alias-state-success-primary,#2f9e63)}
.dsm-card.is-root{min-height:84px;border-style:dashed;border-color:var(--dsw-alias-border-l3,#c8cfda);background:var(--dsw-alias-bg-layer-2,#f7f9fc);cursor:default;box-shadow:none}
.dsm-card.is-root:hover{border-color:var(--dsw-alias-border-l3,#c8cfda);box-shadow:none}
.dsm-card.is-root .dsm-card-kind{background:transparent;border:1px solid var(--dsw-alias-border-l2,#d6dae1);color:var(--dsw-alias-label-secondary,#6b7280)}
.dsm-card.is-drop-target{box-shadow:0 0 0 2px var(--dsw-alias-brand-primary,#247bbf),0 6px 18px rgba(36,123,191,.24);border-style:dashed;border-color:var(--dsw-alias-brand-primary,#247bbf)}
.dsm-card.is-drop-target::after{content:"";position:absolute;right:-9px;top:50%;width:14px;height:14px;margin-top:-7px;border-radius:50%;background:var(--dsw-alias-brand-primary,#247bbf);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary,#247bbf) 24%,transparent)}
.dsm-card-head{display:flex;align-items:center;gap:6px;margin-bottom:5px;min-width:0}
.dsm-card-kind{font-size:10px;padding:0 5px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,#f2f4f7);color:var(--dsw-alias-label-secondary,#6b7280);flex:none}
.dsm-card-current-tag{font-size:10px;line-height:16px;padding:0 6px;border-radius:8px;background:var(--dsw-alias-state-business-primary,#4176e6);color:#fff;flex:none;font-weight:600}
.dsm-card-badge{font-size:10px;line-height:16px;padding:0 6px;border-radius:8px;flex:none;font-weight:600;white-space:nowrap;border:1px solid transparent}
.dsm-card-badge.is-running{background:var(--dsw-alias-state-success-primary,#2f9e63);color:#fff}
.dsm-card-badge.is-waiting{background:var(--dsw-static-amber-500,#f59e0b);color:#fff}
.dsm-card-badge.is-unread{background:color-mix(in srgb,var(--dsw-static-deepseek-100,#e4edfd) 100%,transparent);border-color:color-mix(in srgb,var(--dsw-static-deepseek-500,#4176e6) 34%,transparent);color:var(--dsw-static-deepseek-600,#4868b2)}
.dsm-map-toolbar .dsm-btn[data-dsm-action="back"]{border-color:var(--dsw-alias-state-business-primary,#4176e6);color:var(--dsw-alias-state-business-primary,#4176e6)}
.dsm-map-toolbar .dsm-btn[data-dsm-action="back"]:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4176e6) 10%,transparent)}
.dsm-map-toolbar .dsm-btn[data-dsm-action="filter-unread"][aria-pressed="true"]{border-color:var(--dsw-alias-state-error,#e5484d);color:var(--dsw-alias-state-error,#e5484d);background:color-mix(in srgb,var(--dsw-alias-state-error,#e5484d) 9%,transparent)}
.dsm-map-toolbar .dsm-btn[data-dsm-action="mark-all-read"]{border-color:var(--dsw-alias-state-error,#e5484d);color:var(--dsw-alias-state-error,#e5484d)}
.dsm-map-toolbar .dsm-btn[data-dsm-action="mark-all-read"]:hover{background:color-mix(in srgb,var(--dsw-alias-state-error,#e5484d) 10%,transparent)}
.dsm-card-title{font-size:12px;font-weight:600;line-height:1.45;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}
.dsm-card-meta{margin-top:6px;font-size:10px;color:var(--dsw-alias-label-tertiary,#9aa4b2);display:flex;align-items:center;gap:6px;min-width:0}
.dsm-card-meta span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-card-actions{position:absolute;right:6px;top:6px;display:flex;gap:2px;opacity:0;transition:opacity .12s ease}
.dsm-card:hover .dsm-card-actions,.dsm-card[data-selected="true"] .dsm-card-actions{opacity:1}
.dsm-card-action{border:1px solid var(--dsw-alias-border-l2,#d6dae1);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-secondary,#6b7280);border-radius:6px;width:20px;height:20px;line-height:17px;padding:0;font-size:12px;cursor:pointer;font-family:inherit}
.dsm-card-action:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));color:var(--dsw-alias-label-primary,#1f2329)}
.dsm-map-empty{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;pointer-events:none;color:var(--dsw-alias-label-secondary,#6b7280);text-align:center;padding:24px}
.dsm-map-empty-title{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary,#1f2329)}
.dsm-map-empty-hint{font-size:12px;max-width:420px;line-height:1.6}
.dsm-map-loading{position:absolute;left:50%;top:16px;transform:translateX(-50%);background:var(--dsw-alias-bg-overlay,#fff);border:1px solid var(--dsw-alias-border-l2,#e3e7ee);box-shadow:0 4px 14px rgba(20,30,50,.1);border-radius:9px;padding:6px 12px;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280);pointer-events:none}
.dsm-error-bar{display:flex;align-items:center;gap:10px;padding:6px 14px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d03050) 10%,transparent);color:var(--dsw-alias-state-error-primary,#d03050);font-size:12px;flex:none;border-bottom:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#d03050) 25%,transparent)}
.dsm-error-bar span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-map-status{flex:none;display:flex;align-items:center;gap:14px;padding:5px 14px;border-top:1px solid var(--dsw-alias-border-l1,#eef1f6);font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);min-height:28px;box-sizing:border-box;flex-wrap:wrap}
.dsm-map-status .dsm-spacer{flex:1}
.dsm-legend{display:inline-flex;align-items:center;gap:5px}
.dsm-legend-line{display:inline-block;width:16px;height:0;border-top:1.6px solid}
.dsm-legend-line.is-fork{border-color:var(--dsw-alias-label-tertiary,#9aa4b2)}
.dsm-legend-line.is-knowledge{border-color:var(--dsw-alias-state-success-primary,#2f9e63)}
.dsm-legend-line.is-reference{border-top-style:dashed;border-color:var(--dsw-alias-state-warn-primary,#b07a1f)}
.dsm-legend-line.is-parent{border-top-style:dashed;border-color:var(--dsw-alias-border-l3,#c8cfda)}
.dsm-index-badge{display:inline-flex;align-items:center;gap:5px;padding:1px 7px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,#f2f4f7);color:var(--dsw-alias-label-secondary,#6b7280);font-size:10.5px}
.dsm-index-dot{width:5px;height:5px;border-radius:50%;background:var(--dsw-alias-state-success-primary,#2f9e63)}
.dsm-index-dot.is-running{background:var(--dsw-alias-state-warn-primary,#b07a1f);animation:dsm-pulse 1.4s ease-in-out infinite}
@keyframes dsm-pulse{0%,100%{opacity:.35}50%{opacity:1}}
.dsm-minimap{position:absolute;right:12px;bottom:12px;width:164px;height:112px;border:1px solid var(--dsw-alias-border-l2,#d6dae1);border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-bg-overlay,#fff) 88%,transparent);box-shadow:0 4px 14px rgba(20,30,50,.12);cursor:pointer}
.dsm-overview-hint{position:absolute;left:14px;top:12px;padding:3px 8px;border-radius:7px;background:var(--dsw-alias-bg-overlay,#fff);border:1px solid var(--dsw-alias-border-l2,#e3e7ee);color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px;pointer-events:none}

/* ---------------- overlay: modal / toast / menu ---------------- */
.dsm-modal-mask{position:fixed;inset:0;background:var(--dsw-alias-bg-mask-1,rgba(15,20,30,.38));z-index:1000;display:flex;align-items:center;justify-content:center;padding:24px;pointer-events:auto}
.dsm-modal{width:min(680px,calc(100vw - 48px));max-height:calc(100vh - 96px);display:flex;flex-direction:column;background:var(--dsw-alias-bg-overlay,#fff);color:var(--dsw-alias-label-primary,#1f2329);border:1px solid var(--dsw-alias-border-l2,#dfe3ea);border-radius:12px;box-shadow:0 18px 48px rgba(10,20,40,.22);font-size:13px;overflow:hidden}
.dsm-modal.is-narrow{width:min(460px,calc(100vw - 48px))}
.dsm-modal.is-wide{width:min(860px,calc(100vw - 48px))}
.dsm-modal-head{display:flex;align-items:center;gap:10px;padding:12px 16px 10px;border-bottom:1px solid var(--dsw-alias-border-l1,#eef1f6);flex:none}
.dsm-modal-title{font-size:14px;font-weight:600;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-modal-body{padding:14px 16px;overflow:auto;min-height:0;display:flex;flex-direction:column;gap:10px}
.dsm-modal-foot{display:flex;justify-content:flex-end;gap:8px;padding:10px 16px 14px;border-top:1px solid var(--dsw-alias-border-l1,#eef1f6);flex:none;flex-wrap:wrap}
.dsm-field{display:flex;flex-direction:column;gap:5px}
.dsm-field-label{font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}
.dsm-input,.dsm-textarea{border:1px solid var(--dsw-alias-border-l2,#d6dae1);border-radius:8px;padding:7px 10px;font-size:12.5px;background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font-family:inherit;outline:none;box-sizing:border-box;width:100%}
.dsm-input:focus,.dsm-textarea:focus{border-color:var(--dsw-alias-brand-primary,#247bbf)}
.dsm-textarea{resize:vertical;line-height:1.55;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px}
.dsm-hint{font-size:11.5px;color:var(--dsw-alias-label-tertiary,#9aa4b2);line-height:1.55}
/* canvas "add existing knowledge" picker (docs/usage.md#bring-in-existing-markdown) */
.dsm-pick-list{display:flex;flex-direction:column;gap:1px;max-height:280px;overflow:auto;border:1px solid var(--dsw-alias-border-l2,#e3e7ee);border-radius:8px;padding:4px;background:var(--dsw-alias-bg-layer-1,#fff)}
.dsm-pick-item{display:flex;align-items:center;gap:8px;padding:6px 8px;border:0;border-radius:6px;background:transparent;color:inherit;font-family:inherit;font-size:12.5px;text-align:left;cursor:pointer;width:100%;box-sizing:border-box}
.dsm-pick-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.045))}
.dsm-pick-item.is-active{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}
.dsm-pick-item.is-selected{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#247bbf) 12%,transparent);box-shadow:inset 0 0 0 1px var(--dsw-alias-brand-primary,#247bbf)}
.dsm-pick-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:ltr}
.dsm-pick-dir{flex:none;max-width:44%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--dsw-alias-label-tertiary,#9aa4b2)}
.dsm-pick-badge{flex:none;font-size:10px;line-height:15px;padding:0 6px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#2f9e63) 14%,transparent);color:var(--dsw-alias-state-success-primary,#2f9e63)}
.dsm-pick-state{display:flex;align-items:center;padding:10px 8px;font-size:12px;color:var(--dsw-alias-label-tertiary,#9aa4b2)}
.dsm-pick-error{padding:6px 8px;border-radius:7px;line-height:1.5;white-space:normal}
.dsm-pick-pathrow{display:flex;align-items:center;gap:8px}
.dsm-pick-pathrow .dsm-input{flex:1}
.dsm-pick-selection{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* explorer chrome (docs/usage.md#bring-in-existing-markdown: drive → folder → .md) */
.dsm-browse-toolbar{display:flex;align-items:center;gap:6px}
.dsm-browse-toolbar .dsm-input{flex:1;min-width:0}
.dsm-browse-shortcuts{display:flex;flex-wrap:wrap;gap:6px}
.dsm-browse-shortcut{border:1px solid var(--dsw-alias-border-l2,#d6dae1);background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;border-radius:7px;padding:3px 9px;font-size:11.5px;font-family:inherit;cursor:pointer;max-width:230px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-browse-shortcut:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.045))}
.dsm-browse-crumbs{display:flex;align-items:center;flex-wrap:wrap;gap:2px;min-height:20px;font-size:12px}
.dsm-browse-crumb{border:0;background:transparent;color:var(--dsw-alias-brand-primary,#247bbf);font-family:inherit;font-size:12px;padding:1px 4px;border-radius:5px;cursor:pointer;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-browse-crumb:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05))}
.dsm-browse-crumb-sep{color:var(--dsw-alias-label-tertiary,#9aa4b2);font-size:11px}
.dsm-browse-icon{flex:none;width:16px;text-align:center;opacity:.85}
.dsm-source-chip{align-self:flex-start;font-size:11px;padding:2px 8px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,#f2f4f7);color:var(--dsw-alias-label-secondary,#6b7280)}
.dsm-check{display:flex;align-items:flex-start;gap:8px;font-size:12.5px;line-height:1.5;cursor:pointer;user-select:none}
.dsm-check input{margin:2px 0 0}
.dsm-radio-row{display:flex;gap:16px;flex-wrap:wrap}
.dsm-kv{display:grid;grid-template-columns:120px 1fr;gap:4px 12px;font-size:12px}
.dsm-kv dt{color:var(--dsw-alias-label-secondary,#6b7280)}
.dsm-kv dd{margin:0;word-break:break-all;color:var(--dsw-alias-label-primary,#1f2329)}
.dsm-toast-stack{position:fixed;left:50%;bottom:34px;transform:translateX(-50%);z-index:1100;display:flex;flex-direction:column;gap:8px;align-items:center;pointer-events:none}
.dsm-toast{pointer-events:none;display:flex;align-items:center;gap:10px;max-width:min(620px,calc(100vw - 48px));background:var(--dsw-alias-toast-bg,rgba(23,28,38,.94));color:var(--dsw-alias-toast-label,#fff);font-size:12.5px;line-height:1.5;padding:8px 12px;border-radius:9px;box-shadow:0 10px 28px rgba(0,0,0,.22)}
.dsm-toast-msg{flex:1}
.dsm-toast-action{pointer-events:auto;border:1px solid color-mix(in srgb,var(--dsw-alias-toast-label,#fff) 40%,transparent);background:transparent;color:var(--dsw-alias-toast-label,#fff);border-radius:6px;padding:2px 8px;font-size:11.5px;cursor:pointer;font-family:inherit;flex:none}
.dsm-toast-action:hover{background:color-mix(in srgb,var(--dsw-alias-toast-label,#fff) 14%,transparent)}
.dsm-menu{position:fixed;z-index:1050;min-width:190px;max-height:60vh;overflow:auto;padding:5px;background:var(--dsw-alias-bg-overlay,#fff);color:var(--dsw-alias-label-primary,#1f2329);border:1px solid var(--dsw-alias-border-l2,#dfe3ea);border-radius:9px;box-shadow:0 12px 32px rgba(10,20,40,.18);font-size:12.5px;pointer-events:auto}
.dsm-menu-item{display:flex;align-items:center;gap:8px;padding:6px 9px;border-radius:6px;cursor:pointer;white-space:nowrap}
.dsm-menu-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05))}
.dsm-menu-item.is-danger{color:var(--dsw-alias-state-error-primary,#d03050)}
.dsm-menu-sep{height:1px;margin:4px 2px;background:var(--dsw-alias-border-l1,#eef1f6)}
.dsm-spin{width:12px;height:12px;border-radius:50%;border:2px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#247bbf) 28%,transparent);border-top-color:var(--dsw-alias-brand-primary,#247bbf);animation:dsm-spin .8s linear infinite;display:inline-block;vertical-align:-2px;margin-right:6px}
@keyframes dsm-spin{to{transform:rotate(360deg)}}
`

    function injectStyles() {
      if (typeof document === 'undefined') return () => {}
      const style = document.createElement('style')
      style.dataset.dsm = 'dsh-session-mapper'
      style.textContent = CSS
      document.head.appendChild(style)
      return () => style.remove()
    }

    // ---------------------------------------------------------------- 9. overlay views
    function Modal({ dialog, deps, children, footer, className, attrs }) {
      const close = () => {
        // One dismiss path for ✕, mask click and Esc; a dialog may own the
        // semantics (e.g. knowledge generation aborts its RPC).
        deps.ui.dismissDialog(dialog.id)
      }
      const dismissible = dialog.props?.dismissible !== false && dialog.dismissible !== false
      return h(
        'div',
        {
          className: 'dsm-modal-mask',
          onMouseDown: (event) => {
            if (event.target === event.currentTarget && dismissible) close()
          },
        },
        h(
          'div',
          { className: `dsm-modal${className ? ` ${className}` : ''}`, role: 'dialog', 'aria-modal': 'true', 'data-dsm-dialog': dialog.type, ...(attrs ?? {}) },
          h(
            'div',
            { className: 'dsm-modal-head' },
            h('div', { className: 'dsm-modal-title' }, dialog.props?.title ?? ''),
            dismissible ? h('button', { className: 'dsm-icon-btn', type: 'button', onClick: close, 'aria-label': 'close' }, '✕') : null,
          ),
          h('div', { className: 'dsm-modal-body' }, children),
          footer ? h('div', { className: 'dsm-modal-foot' }, footer) : null,
        ),
      )
    }

    function ConfirmDialog({ dialog, deps }) {
      const t = deps.t
      const settle = (value) => {
        deps.ui.closeDialog(dialog.id)
        if (typeof dialog.resolve === 'function') dialog.resolve(value)
      }
      useEffect(() => deps.ui.onDismiss(dialog.id, () => settle(false)), [dialog.id])
      const danger = dialog.props?.danger === true
      return h(
        Modal,
        {
          dialog,
          deps,
          footer: h(
            React.Fragment,
            null,
            h('button', { className: 'dsm-btn', type: 'button', onClick: () => settle(false) }, dialog.props?.cancelText ?? t('cancel')),
            h('button', { className: `dsm-btn ${danger ? 'is-danger' : 'is-primary'}`, type: 'button', onClick: () => settle(true) }, dialog.props?.confirmText ?? t('confirm')),
          ),
        },
        dialog.props?.message ? h('div', { style: { lineHeight: 1.65, whiteSpace: 'pre-wrap' } }, dialog.props.message) : null,
      )
    }

    function AlertDialog({ dialog, deps }) {
      const t = deps.t
      const settle = (value) => {
        deps.ui.closeDialog(dialog.id)
        if (typeof dialog.resolve === 'function') dialog.resolve(value)
      }
      useEffect(() => deps.ui.onDismiss(dialog.id, () => settle(true)), [dialog.id])
      const actions = Array.isArray(dialog.props?.actions) && dialog.props.actions.length > 0 ? dialog.props.actions : [{ label: t('ok'), value: true }]
      return h(
        Modal,
        {
          dialog,
          deps,
          footer: actions.map((action, index) =>
            h(
              'button',
              {
                key: `${dialog.id}-action-${index}`,
                className: `dsm-btn ${action.kind === 'primary' ? 'is-primary' : action.kind === 'danger' ? 'is-danger' : ''}`,
                type: 'button',
                onClick: () => {
                  if (typeof action.onClick === 'function') action.onClick()
                  settle(action.value ?? true)
                },
              },
              action.label,
            ),
          ),
        },
        dialog.props?.message ? h('div', { style: { lineHeight: 1.65, whiteSpace: 'pre-wrap' } }, dialog.props.message) : null,
        dialog.props?.detail ? h('div', { className: 'dsm-hint' }, dialog.props.detail) : null,
      )
    }

    function PromptDialog({ dialog, deps }) {
      const t = deps.t
      const [value, setValue] = useState(dialog.props?.value ?? '')
      const settle = (result) => {
        deps.ui.closeDialog(dialog.id)
        if (typeof dialog.resolve === 'function') dialog.resolve(result)
      }
      useEffect(() => deps.ui.onDismiss(dialog.id, () => settle(null)), [dialog.id])
      return h(
        Modal,
        {
          dialog,
          deps,
          className: 'is-narrow',
          footer: h(
            React.Fragment,
            null,
            h('button', { className: 'dsm-btn', type: 'button', onClick: () => settle(null) }, t('cancel')),
            h('button', { className: 'dsm-btn is-primary', type: 'button', disabled: !String(value).trim(), onClick: () => settle(value) }, dialog.props?.confirmText ?? t('confirm')),
          ),
        },
        dialog.props?.message ? h('div', { className: 'dsm-hint' }, dialog.props.message) : null,
        h(
          'div',
          { className: 'dsm-field' },
          h('label', { className: 'dsm-field-label' }, dialog.props?.label ?? ''),
          h('input', {
            className: 'dsm-input',
            autoFocus: true,
            value,
            placeholder: dialog.props?.placeholder ?? '',
            onChange: (event) => setValue(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') settle(value)
              if (event.key === 'Escape') settle(null)
            },
          }),
        ),
      )
    }

    function ForkBlankDialog({ dialog, deps }) {
      const t = deps.t
      const settle = (value) => {
        deps.ui.closeDialog(dialog.id)
        if (typeof dialog.resolve === 'function') dialog.resolve(value)
      }
      useEffect(() => deps.ui.onDismiss(dialog.id, () => settle('cancel')), [dialog.id])
      return h(
        Modal,
        {
          dialog,
          deps,
          className: 'is-narrow',
          footer: h(
            React.Fragment,
            null,
            h('button', { className: 'dsm-btn', type: 'button', onClick: () => settle('cancel') }, t('cancel')),
            h('button', { className: 'dsm-btn is-primary', type: 'button', onClick: () => settle('empty-child') }, t('forkBlankConfirm')),
          ),
        },
        h('div', { style: { lineHeight: 1.7 } }, dialog.props?.message ?? t('forkBlankBody')),
      )
    }

    /**
     * Knowledge-generation dialog (UX v2, docs/usage.md#knowledge§2):
     *  - the notes textarea starts with the reusable-summary prompt and stays fully
     *    editable/clearable (cleared → the RPC carries no `instructions`);
     *  - confirming CLOSES the dialog immediately and starts the async pipeline
     *    (placeholder card → auto-save → unread), so there is no second confirm step.
     */
    function GenerateDialog({ dialog, deps }) {
      const t = deps.t
      const props = dialog.props ?? {}
      const [topic, setTopic] = useState('')
      // Default notes = ordinary editable text (not a locked prompt, spec §1).
      const [instructions, setInstructions] = useState(() => t('generateDefaultInstructions'))
      const closedRef = useRef(false)
      const close = () => {
        if (closedRef.current) return
        closedRef.current = true
        deps.ui.closeDialog(dialog.id)
        if (typeof dialog.resolve === 'function') dialog.resolve(undefined)
      }
      useEffect(() => deps.ui.onDismiss(dialog.id, close), [dialog.id])
      const submit = () => {
        if (closedRef.current) return
        closedRef.current = true
        const trimmedTopic = String(topic).trim()
        const notes = String(instructions).trim()
        // Close first: generation continues in the background (the placeholder card
        // on the map is the progress surface, not this dialog).
        deps.ui.closeDialog(dialog.id)
        if (typeof dialog.resolve === 'function') dialog.resolve({ started: true })
        void deps.actions.startKnowledgeGeneration({
          workspaceRoot: props.workspaceRoot,
          sourceKind: props.sourceKind,
          sourceId: props.sourceId,
          sourceTitle: props.sourceTitle,
          topic: trimmedTopic,
          instructions: notes,
        })
      }
      return h(
        Modal,
        {
          dialog: { ...dialog, props: { ...props, title: `${t('generateTitle')}` } },
          deps,
          footer: h(
            'div',
            { style: { display: 'flex', gap: 8 } },
            h('button', { className: 'dsm-btn', type: 'button', onClick: close }, t('cancel')),
            h('button', { className: 'dsm-btn is-primary', type: 'button', onClick: submit, 'data-dsm-action': 'generate-confirm' }, t('generate')),
          ),
        },
        props.sourceTitle ? h('div', { className: 'dsm-source-chip' }, t('generateFor', { title: props.sourceTitle })) : null,
        h(
          'div',
          { className: 'dsm-field' },
          h('label', { className: 'dsm-field-label' }, t('generateTopic')),
          h('input', { className: 'dsm-input', value: topic, 'data-dsm-field': 'generate-topic', onChange: (event) => setTopic(event.target.value) }),
        ),
        h(
          'div',
          { className: 'dsm-field' },
          h('label', { className: 'dsm-field-label' }, t('generateInstructions')),
          h('textarea', {
            className: 'dsm-textarea',
            rows: 3,
            value: instructions,
            'data-dsm-field': 'generate-notes',
            onChange: (event) => setInstructions(event.target.value),
          }),
        ),
        h('div', { className: 'dsm-hint' }, t('generateHint')),
      )
    }

    /**
     * Plugin knowledge editor (the old "generate → preview → save" dialog, UX v2 §1.3).
     * Reading stays in the native right sidebar; this dialog only fills the native gap
     * (0.2.1 has no Markdown editor):
     *  - `mode` omitted/'draft': a just-generated draft whose auto-save failed
     *    (`knowledge.save`, prefilled so the content is never lost);
     *  - `knowledgeId` set: an existing entry opened from the card menu / the native
     *    document-preview "Edit" action (`knowledge.update`). Saving re-opens the
     *    native preview so the rendered document reflects the new file.
     */
    function KnowledgeEditorDialog({ dialog, deps }) {
      const t = deps.t
      const props = dialog.props ?? {}
      const draft = props.draft ?? {}
      const editingExisting = typeof props.knowledgeId === 'string' && props.knowledgeId !== ''
      const [title, setTitle] = useState(props.draftTitle ?? draft.title ?? '')
      const [markdown, setMarkdown] = useState(typeof props.markdown === 'string' ? props.markdown : (draft.markdown ?? ''))
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(props.errorText ?? null)
      const readonly = props.readonly === true
      const close = () => deps.ui.closeDialog(dialog.id)
      const save = async () => {
        if (readonly || busy) return
        setBusy(true)
        setError(null)
        try {
          const workspaceRoot = props.workspaceRoot
          const value = editingExisting
            ? await deps.rpc.call(
                'knowledge.update',
                { workspaceRoot, id: props.knowledgeId, title: title.trim() || t('untitled'), markdown },
                { timeoutMs: HOST_TIMEOUT_MS },
              )
            : await deps.rpc.call(
                'knowledge.save',
                {
                  workspaceRoot,
                  draftId: props.draftId,
                  source: props.source ?? { kind: 'session', id: '' },
                  title: title.trim() || draft.title || t('untitled'),
                  markdown,
                  ...(Array.isArray(props.tags) ? { tags: props.tags } : {}),
                },
                { timeoutMs: HOST_TIMEOUT_MS },
              )
          close()
          const saved = value ?? {}
          if (editingExisting) {
            // the user just read/edited it → no green dot
            deps.knowledgeUnreadStore?.clear?.(props.knowledgeId)
            deps.ui.toast(t('toastKnowledgeUpdated'))
            // native preview stays the reading surface: re-open it after the write so
            // the rendered markdown refreshes (best effort). A canvas-added document is
            // renamed together with its title, so rebuild the address from the NEW path.
            const nextAddress = typeof saved.path === 'string' && saved.path !== ''
              ? nativeAddressForDoc({ ...props, path: saved.path })
              : props.nativeAddress
            deps.actions.refreshNativePreview?.(nextAddress)
          } else {
            const path = saved.path ?? saved.file ?? ''
            const mention = path ? knowledgeMention(relativeKnowledgePath(props.workspaceRoot, { path })) : ''
            deps.ui.toast(t('toastSaved'), {
              action: mention
                ? {
                    label: t('copyMention'),
                    onClick: () => {
                      copyText(mention).then((ok) => ok && deps.ui.toast(t('toastCopiedPath')))
                    },
                  }
                : undefined,
            })
          }
          deps.actions.afterKnowledgeSaved(saved)
        } catch (failure) {
          setError(t('saveFailed', { message: failure?.message ?? String(failure) }))
        } finally {
          setBusy(false)
        }
      }
      const knowledgePath = props.knowledgePath ?? draft.path ?? ''
      const mention = knowledgePath ? knowledgeMention(relativeKnowledgePath(props.workspaceRoot, { path: knowledgePath })) : ''
      return h(
        Modal,
        {
          dialog: {
            ...dialog,
            props: {
              ...props,
              title: props.title ?? (editingExisting ? t('knowledgeEditorTitle') : t('knowledgeDraftEditorTitle')),
            },
          },
          deps,
          className: 'is-wide',
          footer: h(
            'div',
            { style: { display: 'flex', gap: 8 } },
            mention
              ? h(
                  'button',
                  {
                    className: 'dsm-btn',
                    type: 'button',
                    onClick: () => {
                      copyText(mention).then((ok) => ok && deps.ui.toast(t('toastCopiedPath')))
                    },
                  },
                  t('copyMention'),
                )
              : null,
            h('button', { className: 'dsm-btn', type: 'button', onClick: close, disabled: busy }, readonly ? t('close') : t('cancel')),
            readonly
              ? null
              : h(
                  'button',
                  { className: 'dsm-btn is-primary', type: 'button', disabled: busy, onClick: save, 'data-dsm-action': 'knowledge-editor-save' },
                  busy ? h('span', null, h('span', { className: 'dsm-spin' }), t('saving')) : t('save'),
                ),
          ),
        },
        props.source?.title ? h('div', { className: 'dsm-source-chip' }, `${t('previewSource')}: ${props.source.title}`) : null,
        props.hint ? h('div', { className: 'dsm-hint', 'data-dsm-hint': 'editor' }, props.hint) : null,
        h(
          'div',
          { className: 'dsm-field' },
          h('label', { className: 'dsm-field-label' }, t('previewTitleField')),
          h('input', {
            className: 'dsm-input',
            value: title,
            disabled: readonly || busy,
            'data-dsm-field': 'knowledge-title',
            onChange: (event) => setTitle(event.target.value),
          }),
        ),
        h(
          'div',
          { className: 'dsm-field' },
          h('label', { className: 'dsm-field-label' }, `${t('previewChars', { n: String(markdown).length })}`),
          h('textarea', {
            className: 'dsm-textarea',
            rows: 14,
            value: markdown,
            disabled: readonly || busy,
            'data-dsm-field': 'knowledge-markdown',
            onChange: (event) => setMarkdown(event.target.value),
          }),
        ),
        error ? h('div', { className: 'dsm-error-bar', style: { borderRadius: 8 } }, error) : null,
      )
    }

    /**
     * 「增加已有知识」 picker (docs/usage.md#bring-in-existing-markdown).
     *
     * An EXPLORER over the whole machine instead of a workspace search: 「此电脑」 →
     * drive → folders → `.md` file, all through Host `fs.browse` (§2.1). Opened from the
     * canvas context menu with `props = {workspaceRoot, anchor}`; the browsing session
     * itself lives in `deps.browseStore` (started by `actions.openAddExistingKnowledge`)
     * so this component stays a view and the acceptance hooks can drive it.
     *
     *  - locations: shortcuts (workspace/knowledge/home/…) + breadcrumbs + address bar;
     *  - the listing only shows folders and Markdown files (dirs first, name asc);
     *  - single click selects a file, double click selects + confirms;
     *  - confirming runs the shared `actions.addExistingKnowledge` pipeline (adopt →
     *    place the card at the right-click anchor) and closes only on success, so a
     *    Host error (`E_INVALID` / `E_NOT_FOUND` / `E_SOURCE`) stays visible here.
     */
    function KnowledgePickDialog({ dialog, deps }) {
      const t = deps.t
      const props = dialog.props ?? {}
      const browser = deps.browseStore
      const state = useStore(browser.store)
      const workspaceRoot = state.workspaceRoot || (typeof props.workspaceRoot === 'string' ? props.workspaceRoot : '')
      // the address bar is a local draft until Enter (it follows every navigation below)
      const [address, setAddress] = useState(state.mode === 'dir' ? state.path : '')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      // Esc / mask / ✕ / cancel all dismiss through the ui store; the flag stops the
      // in-flight confirm from touching state after the dialog is gone, and closing the
      // browsing session invalidates every request still in flight.
      const closedRef = useRef(false)
      useEffect(
        () =>
          deps.ui.onDismiss(dialog.id, () => {
            closedRef.current = true
            browser.close()
            deps.ui.closeDialog(dialog.id)
          }),
        [dialog.id],
      )
      useEffect(() => {
        setAddress(state.mode === 'dir' ? state.path : '')
      }, [state.mode, state.path])
      const loading = state.loading === true
      const selected = typeof state.selected === 'string' && state.selected !== '' ? state.selected : ''
      const entries = Array.isArray(state.entries) ? state.entries : []
      const roots = Array.isArray(state.roots) ? state.roots : []
      const shortcutKeys = {
        workspace: 'browseShortcutWorkspace',
        knowledge: 'browseShortcutKnowledge',
        home: 'browseShortcutHome',
        desktop: 'browseShortcutDesktop',
        documents: 'browseShortcutDocuments',
        downloads: 'browseShortcutDownloads',
      }
      const shortcuts = (Array.isArray(state.shortcuts) ? state.shortcuts : []).map((shortcut) =>
        Object.hasOwn(shortcutKeys, shortcut.id)
          ? { ...shortcut, label: t(shortcutKeys[shortcut.id]) }
          : shortcut,
      )
      const crumbs = browseCrumbs(state.mode === 'dir' ? state.path : '', { rootLabel: t('browseThisPc') })
      const loadError = state.error ? browseErrorText(state.error, t) : null
      const navigate = (path) => {
        setError(null)
        void browser.go(path ?? '')
      }
      const refresh = () => {
        setError(null)
        void browser.refresh()
      }
      const goUp = () => {
        // at 「此电脑」 there is nothing above: the control is a safe no-op
        if (state.mode !== 'dir') return
        setError(null)
        void browser.go(parentBrowsePath(state.path) ?? '')
      }
      const confirmPath = async (path) => {
        const target = typeof path === 'string' && path !== '' ? path : selected
        if (busy || target === '') return
        setBusy(true)
        setError(null)
        try {
          const result = await deps.actions.addExistingKnowledge({
            workspaceRoot,
            path: target,
            anchor: props.anchor,
          })
          if (result?.ok === true) {
            closedRef.current = true
            browser.close()
            deps.ui.closeDialog(dialog.id)
            return
          }
          if (!closedRef.current) setError(t('pickKnowledgeFailed', { message: errorTextOf(result?.error, t) }))
        } catch (failure) {
          if (!closedRef.current) setError(t('pickKnowledgeFailed', { message: errorTextOf(failure, t) }))
        } finally {
          if (!closedRef.current) setBusy(false)
        }
      }
      const submitAddress = (raw) => {
        const value = String(raw ?? address).trim()
        if (value === '') return
        navigate(value)
      }
      /** Double click on a file = select + confirm (folders just enter, see the row). */
      const openEntry = (entry) => {
        if (!entry) return
        if (entry.kind === 'dir') {
          navigate(entry.path)
          return
        }
        browser.select(entry.path)
        void confirmPath(entry.path)
      }
      const formatMtime = (entry) => {
        const ms = Number(entry?.mtimeMs)
        if (!Number.isFinite(ms) || ms <= 0) return ''
        try {
          return new Date(ms).toLocaleString()
        } catch {
          return ''
        }
      }
      const selectionLabel = selected ? t('browseSelected', { path: selected }) : ''
      const rows =
        state.mode === 'roots'
          ? roots.map((root, index) =>
              h(
                'button',
                {
                  key: `drive-${root.path ?? index}`,
                  type: 'button',
                  role: 'option',
                  className: 'dsm-pick-item',
                  'data-dsm-browse-drive': root.path ?? '',
                  'data-dsm-browse-path': root.path ?? '',
                  'data-dsm-browse-name': root.name ?? root.path ?? '',
                  title: root.path ?? '',
                  onClick: () => navigate(root.path ?? ''),
                },
                h('span', { className: 'dsm-browse-icon' }, '💽'),
                h('span', { className: 'dsm-pick-path' }, root.name ?? root.path ?? ''),
              ),
            )
          : entries.map((entry, index) => {
              const isFile = entry.kind === 'file'
              const isSelected = isFile && selected === entry.path
              const meta = [formatBrowseSize(entry.size), formatMtime(entry)].filter((part) => part !== '').join(' · ')
              return h(
                'button',
                {
                  key: entry.path !== '' ? entry.path : `entry-${index}`,
                  type: 'button',
                  role: 'option',
                  'aria-selected': isSelected ? 'true' : 'false',
                  className: `dsm-pick-item${isSelected ? ' is-selected' : ''}`,
                  'data-dsm-browse-entry': '',
                  'data-dsm-browse-kind': isFile ? 'file' : 'dir',
                  'data-dsm-browse-path': entry.path,
                  'data-dsm-browse-name': entry.name ?? '',
                  'data-dsm-browse-selected': isSelected ? 'true' : undefined,
                  title: entry.path,
                  onClick: () => {
                    if (isFile) browser.select(entry.path)
                    else navigate(entry.path)
                  },
                  onDoubleClick: () => openEntry(entry),
                },
                h('span', { className: 'dsm-browse-icon' }, isFile ? '📄' : '📁'),
                h('span', { className: 'dsm-pick-path' }, entry.name ?? ''),
                meta !== '' ? h('span', { className: 'dsm-pick-dir' }, meta) : null,
              )
            })
      return h(
        Modal,
        {
          dialog: { ...dialog, props: { ...props, title: props.title ?? t('pickKnowledgeTitle') } },
          deps,
          className: 'is-wide',
          // acceptance reads the browsing mode straight off the dialog element
          attrs: { 'data-dsm-browse-mode': state.mode },
          footer: h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, width: '100%' } },
            // always rendered (empty attribute = nothing selected yet) so the marker is stable
            h('span', { className: 'dsm-hint dsm-pick-selection', 'data-dsm-pick-selection': selected }, selectionLabel),
            h('span', { style: { flex: 1 } }),
            h('button', { className: 'dsm-btn', type: 'button', disabled: busy, onClick: () => deps.ui.dismissDialog(dialog.id) }, t('cancel')),
            h(
              'button',
              {
                className: 'dsm-btn is-primary',
                type: 'button',
                'data-dsm-action': 'confirm-add-knowledge',
                disabled: selected === '' || busy,
                onClick: () => confirmPath(selected),
              },
              busy ? h('span', null, h('span', { className: 'dsm-spin' }), t('browseConfirm')) : t('browseConfirm'),
            ),
          ),
        },
        h('div', { className: 'dsm-hint', 'data-dsm-hint': 'pick-knowledge' }, t('browseHint')),
        h(
          'div',
          { className: 'dsm-browse-toolbar' },
          h(
            'button',
            {
              className: 'dsm-btn',
              type: 'button',
              'data-dsm-browse-up': '',
              onClick: goUp,
            },
            t('browseUp'),
          ),
          h('input', {
            className: 'dsm-input',
            value: address,
            autoFocus: true,
            'data-dsm-browse-path': '',
            'aria-label': t('browseAddress'),
            // roots mode has no directory yet: the placeholder names the location instead
            placeholder: state.mode === 'dir' ? t('browseAddress') : t('browseThisPc'),
            onChange: (event) => {
              setAddress(event.target.value)
              setError(null)
            },
            onKeyDown: (event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              // read the DOM value (the state update for this keystroke may still be pending)
              submitAddress(event.target?.value)
            },
          }),
          h(
            'button',
            { className: 'dsm-btn', type: 'button', 'data-dsm-browse-refresh': '', onClick: refresh },
            t('browseRefresh'),
          ),
        ),
        h(
          'div',
          { className: 'dsm-browse-crumbs', 'data-dsm-browse-crumbs': '' },
          ...crumbs.map((crumb, index) =>
            h(
              React.Fragment,
              { key: `crumb-${index}` },
              index > 0 ? h('span', { className: 'dsm-browse-crumb-sep' }, '›') : null,
              h(
                'button',
                {
                  className: 'dsm-browse-crumb',
                  type: 'button',
                  'data-dsm-crumb': crumb.path ?? '',
                  'data-dsm-crumb-index': String(index),
                  title: crumb.path ?? t('browseThisPc'),
                  onClick: () => navigate(crumb.path ?? ''),
                },
                crumb.label,
              ),
            ),
          ),
        ),
        shortcuts.length > 0
          ? h(
              'div',
              { className: 'dsm-browse-shortcuts', 'data-dsm-browse-shortcuts': '' },
              ...shortcuts.map((shortcut, index) =>
                h(
                  'button',
                  {
                    key: `shortcut-${shortcut.id || index}`,
                    className: 'dsm-browse-shortcut',
                    type: 'button',
                    'data-dsm-browse-shortcut': shortcut.id,
                    'data-dsm-browse-label': shortcut.label,
                    'data-dsm-browse-path': shortcut.path,
                    title: shortcut.path,
                    onClick: () => navigate(shortcut.path),
                  },
                  shortcut.label,
                ),
              ),
            )
          : null,
        h(
          'div',
          { className: 'dsm-pick-list', role: 'listbox', 'data-dsm-browse-list': '' },
          loading ? h('div', { className: 'dsm-pick-state', 'data-dsm-browse-loading': '' }, h('span', { className: 'dsm-spin' }), t('browseLoading')) : null,
          !loading && loadError ? h('div', { className: 'dsm-error-bar dsm-pick-error', 'data-dsm-browse-error': '' }, loadError) : null,
          !loading && !loadError && rows.length === 0
            ? h('div', { className: 'dsm-pick-state', 'data-dsm-browse-empty': '' }, t('browseEmptyFolder'))
            : null,
          // a failed listing shows only the error: stale rows from the previous folder would
          // look clickable even though the directory on screen is still the old one
          ...(loading || loadError ? [] : rows),
        ),
        h('div', { className: 'dsm-hint', 'data-dsm-hint': 'browse-only-markdown' }, t('browseOnlyMarkdown')),
        error
          ? h(
              'div',
              { className: 'dsm-error-bar dsm-pick-error', style: { borderRadius: 8 }, 'data-dsm-pick-error': 'submit', 'data-dsm-browse-error': 'submit' },
              error,
            )
          : null,
      )
    }

    function SettingsDialog({ dialog, deps }) {
      const t = deps.t
      const prefs = useStore(deps.prefsStore)
      const host = useStore(deps.mapData.store)
      const workspace = deps.mapData.workspaceNow()
      const settings = host.settings ?? {}
      const knowledgeDir = settings.knowledgeDir ?? settings.knowledge?.dir ?? settings.knowledgeDirName
      const dataDir = settings.dataDir ?? settings.dataRoot ?? settings.sidecarDir
      const close = () => deps.ui.closeDialog(dialog.id)
      const radio = (mode, label) =>
        h(
          'label',
          { className: 'dsm-check' },
          h('input', {
            type: 'radio',
            name: 'dsm-sidebar-mode',
            checked: prefs.sidebarMode === mode,
            onChange: () => deps.actions.setSidebarMode(mode),
          }),
          h('span', null, label),
        )
      return h(
        Modal,
        {
          dialog: { ...dialog, props: { ...dialog.props, title: dialog.props?.title ?? t('settingsTitle') } },
          deps,
          className: 'is-narrow',
          footer: h('button', { className: 'dsm-btn is-primary', type: 'button', onClick: close }, t('close')),
        },
        h('div', { className: 'dsm-field' }, h('div', { className: 'dsm-field-label' }, t('settingsSidebar')), h('div', { className: 'dsm-radio-row' }, radio('tree', t('settingsTree')), radio('native', t('settingsNative')))),
        h(
          'label',
          { className: 'dsm-check' },
          h('input', {
            type: 'checkbox',
            checked: prefs.showArchived !== false,
            onChange: (event) => deps.prefsStore.set({ showArchived: event.target.checked }),
          }),
          h('span', null, t('settingsShowArchived')),
        ),
        h(
          'label',
          { className: 'dsm-check' },
          h('input', {
            type: 'checkbox',
            checked: prefs.showSubagents === true,
            onChange: (event) => deps.prefsStore.set({ showSubagents: event.target.checked }),
          }),
          h('span', null, t('settingsShowSubagents')),
        ),
        h(
          'label',
          { className: 'dsm-check', 'data-dsm-pref': 'smartNativeExpansion' },
          h('input', {
            type: 'checkbox',
            checked: prefs.smartNativeExpansion !== false,
            onChange: (event) => deps.prefsStore.set({ smartNativeExpansion: event.target.checked }),
          }),
          h('span', null, t('settingsSmartNative')),
        ),
        h('div', { className: 'dsm-hint', 'data-dsm-hint': 'smart-native-expansion' }, t('settingsSmartNativeHint')),
        prefs.smartNativeExpansion !== false
          ? h(
              'label',
              { className: 'dsm-check', 'data-dsm-pref': 'smartNativeKeepCurrent' },
              h('input', {
                type: 'checkbox',
                checked: prefs.smartNativeKeepCurrent === true,
                onChange: (event) => deps.prefsStore.set({ smartNativeKeepCurrent: event.target.checked }),
              }),
              h('span', null, t('settingsSmartNativeKeepCurrent')),
            )
          : null,
        h(
          'dl',
          { className: 'dsm-kv' },
          h('dt', null, t('settingsWorkspace')),
          h('dd', null, workspace.item?.path ?? '—'),
          h('dt', null, t('settingsKnowledgeDir')),
          h('dd', null, typeof knowledgeDir === 'string' && knowledgeDir !== '' ? knowledgeDir : t('settingsDefault')),
          h('dt', null, t('settingsDataDir')),
          h('dd', null, typeof dataDir === 'string' && dataDir !== '' ? dataDir : t('hostManaged')),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 8, marginTop: 4 } },
          h(
            'button',
            { className: 'dsm-btn', type: 'button', onClick: () => deps.actions.autoLayout() },
            t('resetLayout'),
          ),
          h(
            'button',
            { className: 'dsm-btn', type: 'button', onClick: () => deps.actions.refresh({ force: true }) },
            t('refresh'),
          ),
        ),
        h('div', { className: 'dsm-hint' }, t('settingsFollowHost')),
      )
    }

    function MenuView({ menu, deps }) {
      const t = deps.t
      const ref = useRef(null)
      const [position, setPosition] = useState({ left: menu.x ?? 0, top: menu.y ?? 0 })
      useEffect(() => {
        const node = ref.current
        if (!node) return
        const rect = node.getBoundingClientRect()
        const left = Math.min(menu.x ?? 0, Math.max(8, window.innerWidth - rect.width - 8))
        const top = Math.min(menu.y ?? 0, Math.max(8, window.innerHeight - rect.height - 8))
        setPosition({ left, top })
      }, [menu])
      useEffect(() => {
        const onDown = (event) => {
          if (ref.current && ref.current.contains(event.target)) return
          deps.ui.closeMenu()
        }
        const onKey = (event) => {
          if (event.key === 'Escape') deps.ui.closeMenu()
        }
        document.addEventListener('pointerdown', onDown, true)
        document.addEventListener('keydown', onKey, true)
        return () => {
          document.removeEventListener('pointerdown', onDown, true)
          document.removeEventListener('keydown', onKey, true)
        }
      }, [deps])
      const items = Array.isArray(menu.items) ? menu.items : []
      return h(
        'div',
        { className: 'dsm-menu', ref, style: { left: position.left, top: position.top }, 'data-dsm-menu': menu.kind ?? 'menu' },
        ...items.map((item, index) => {
          if (item.separator) return h('div', { key: `sep-${index}`, className: 'dsm-menu-sep' })
          return h(
            'div',
            {
              key: item.id ?? `item-${index}`,
              className: `dsm-menu-item${item.danger ? ' is-danger' : ''}`,
              ...(item.menuAction
                ? { 'data-dsm-menu-action': item.menuAction, 'data-dsm-menu-item': item.id ?? item.menuAction }
                : {}),
              onClick: () => {
                deps.ui.closeMenu()
                try {
                  item.onSelect?.()
                } catch (error) {
                  console.warn('[dsh-session-mapper] menu action failed:', error)
                }
              },
            },
            h('span', null, item.label ?? ''),
          )
        }),
      )
    }

    function makeDialogHost(deps) {
      return function DialogHost() {
        const state = useStore(deps.ui.store)
        const t = deps.t
        useEffect(() => {
          const onKey = (event) => {
            if (event.key !== 'Escape') return
            const dialogs = deps.ui.store.getSnapshot().dialogs
            if (deps.ui.store.getSnapshot().menu) {
              deps.ui.closeMenu()
              return
            }
            if (dialogs.length > 0) {
              const top = dialogs[dialogs.length - 1]
              // route Esc through the dialog's own dismiss handler (e.g. abort RPC)
              deps.ui.dismissDialog(top.id)
            }
          }
          document.addEventListener('keydown', onKey, true)
          return () => document.removeEventListener('keydown', onKey, true)
        }, [])
        return h(
          React.Fragment,
          null,
          ...state.dialogs.map((dialog) => {
            if (dialog.type === 'confirm') return h(ConfirmDialog, { key: dialog.id, dialog, deps })
            if (dialog.type === 'alert') return h(AlertDialog, { key: dialog.id, dialog, deps })
            if (dialog.type === 'prompt') return h(PromptDialog, { key: dialog.id, dialog, deps })
            if (dialog.type === 'fork-blank') return h(ForkBlankDialog, { key: dialog.id, dialog, deps })
            if (dialog.type === 'knowledge-generate') return h(GenerateDialog, { key: dialog.id, dialog, deps })
            // UX v2: `knowledge-preview` is now the plugin's knowledge EDITOR (the old
            // generate→preview→save flow is gone; reading happens in the native sidebar).
            if (dialog.type === 'knowledge-preview' || dialog.type === 'knowledge-editor') {
              return h(KnowledgeEditorDialog, { key: dialog.id, dialog, deps })
            }
            // canvas right-click 「增加已有知识」 picker (docs/usage.md#bring-in-existing-markdown)
            if (dialog.type === 'knowledge-pick') return h(KnowledgePickDialog, { key: dialog.id, dialog, deps })
            if (dialog.type === 'settings') return h(SettingsDialog, { key: dialog.id, dialog, deps })
            return h(AlertDialog, { key: dialog.id, dialog: { ...dialog, type: 'alert', props: { title: dialog.type, message: '' } }, deps })
          }),
          state.menu ? h(MenuView, { key: 'menu', menu: state.menu, deps }) : null,
          h(
            'div',
            { className: 'dsm-toast-stack' },
            ...state.toasts.map((toast) =>
              h(
                'div',
                { key: toast.id, className: 'dsm-toast' },
                h('span', { className: 'dsm-toast-msg' }, toast.message),
                toast.action
                  ? h(
                      'button',
                      {
                        className: 'dsm-toast-action',
                        type: 'button',
                        onClick: () => {
                          toast.action.onClick?.()
                          deps.ui.dismissToast(toast.id)
                        },
                      },
                      toast.action.label ?? t('ok'),
                    )
                  : null,
              ),
            ),
          ),
        )
      }
    }

    /**
     * Native document-preview header action (UX v2 §1.3): "Edit" for Markdown files
     * inside the workspace knowledge directory only. The native preview itself stays
     * read-only; the button opens the plugin editor (`knowledge.update`).
     *
     * Registered on the public slot `sidebar.right.tab.document.actions`. Slot props
     * vary by DSH build (`docs/usage.md#knowledge`), so the absolute path
     * is resolved defensively:
     *  1. from the props (`knowledgeDocPathFromProps`);
     *  2. otherwise read from the preview DOM (`[data-textpreview-url]` /
     *     `[data-textpreview-path]`), which the native document preview always sets
     *     (observed DSH UI behavior), via a mount effect.
     */
    function makeKnowledgeDocAction(deps) {
      return function KnowledgeDocumentAction(props) {
        const t = deps.t
        const propsPath = knowledgeDocPathFromProps(props)
        const [domPath, setDomPath] = useState(undefined)
        useEffect(() => {
          if (propsPath) return
          const readDomPath = () => {
            try {
              const preview = document.querySelectorAll?.('[data-textpreview-url]') ?? []
              for (const node of preview) {
                const uri = typeof node.getAttribute === 'function' ? node.getAttribute('data-textpreview-url') : undefined
                const resolved = uri ? resolveResourceUri(uri) : undefined
                if (resolved?.path) return resolved.path
              }
              const label = document.querySelector?.('[data-textpreview-path][title]')
              const title = label && typeof label.getAttribute === 'function' ? label.getAttribute('title') : undefined
              if (typeof title === 'string' && title.trim() !== '') return title
            } catch {
              /* DOM probe is best effort */
            }
            return undefined
          }
          const found = readDomPath()
          if (found) setDomPath(found)
        }, [propsPath])
        const rawPath = propsPath ?? domPath
        const workspace = deps.actions.currentWorkspace?.()
        const workspaceRoot = (typeof props?.workspaceRoot === 'string' && props.workspaceRoot) || workspace?.path
        if (!rawPath || !workspaceRoot) return null
        if (!isMarkdownPath(rawPath)) return null
        // The native preview's `data-textpreview-url` can carry a workspace-relative
        // path (the address we opened with); normalize before the directory gate.
        const absolutePath = toWorkspaceAbsolutePath(workspaceRoot, rawPath)
        // Accept anything the Host lists as a knowledge entry (custom knowledge dir,
        // symlink/realpath differences) in addition to the default-directory rule.
        const knownKnowledge =
          typeof deps.mapData?.getSnapshot === 'function' &&
          (deps.mapData.getSnapshot().knowledge ?? []).some((doc) => normPath(doc?.path) === normPath(absolutePath))
        if (!knownKnowledge && !isUnderKnowledgeDir(absolutePath, workspaceRoot, knowledgeDirNameOf(deps))) return null
        return h(
          'button',
          {
            className: 'dsm-btn',
            type: 'button',
            'data-dsm-action': 'edit-knowledge',
            'data-dsm-kb-path': absolutePath,
            title: t('editKnowledge'),
            onClick: (event) => {
              event?.stopPropagation?.()
              void deps.actions.editKnowledgeByPath(absolutePath)
            },
          },
          t('editKnowledge'),
        )
      }
    }

    // ---------------------------------------------------------------- 10. map page
    function makeEntryIcon(deps) {
      return function EntryIcon(props) {
        const size = props?.size ?? 18
        const unread = useStore(deps.unreadStore.store)
        const count = unread?.count ?? 0
        const badge = unreadBadgeLabel(count)
        return h(
          'span',
          {
            className: 'dsm-entry-wrap',
            'data-dsm-entry': '',
            'data-dsm-unread-count': String(count),
            title: count > 0 ? deps.t('unreadBadgeTitle', { n: count }) : undefined,
          },
          h(
            'svg',
            { className: 'dsm-entry-icon', width: size, height: size, viewBox: '0 0 64 64', 'aria-hidden': 'true' },
            h('rect', { x: 5, y: 5, width: 54, height: 54, rx: 13, fill: 'none', stroke: 'currentColor', strokeWidth: 4, opacity: 0.32 }),
            h('rect', { x: 16, y: 17, width: 12, height: 12, rx: 3, fill: 'currentColor' }),
            h('rect', { x: 36, y: 17, width: 12, height: 12, rx: 3, fill: 'currentColor', opacity: 0.5 }),
            h('rect', { x: 26, y: 37, width: 12, height: 12, rx: 3, fill: 'currentColor', opacity: 0.75 }),
            h('path', { d: 'M28 23h8M32 29v8', stroke: 'currentColor', strokeWidth: 3, strokeLinecap: 'round', opacity: 0.55 }),
          ),
          count > 0
            ? h(
                'span',
                { className: 'dsm-entry-badge', 'data-dsm-unread-badge': '', 'aria-label': deps.t('unreadBadgeTitle', { n: count }) },
                badge,
              )
            : null,
        )
      }
    }

    /**
     * Is this session currently unread (automatic or manual)? Used to decide the
     * context-menu entry: 「标为已读」 when unread, 「标为未读」 when read (§8A.3).
     */
    function sessionUnreadNow(deps, sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return false
      try {
        const snapshot = deps.unreadStore?.compute?.()
        return Array.isArray(snapshot?.ids) && snapshot.ids.includes(sessionId)
      } catch {
        return false
      }
    }

    function buildMenuItemsForSession(deps, row) {
      const t = deps.t
      const archived = new Set(workspacesSnapshot(deps.ctx).archivedSessionIds ?? []).has(row.id)
      const unread = sessionUnreadNow(deps, row.id)
      const markItem = unread
        ? {
            id: 'mark-read',
            label: t('markRead'),
            menuAction: 'mark-read',
            onSelect: () => deps.actions.markSessionRead(row.id),
          }
        : {
            id: 'mark-unread',
            label: t('markUnread'),
            menuAction: 'mark-unread',
            onSelect: () => deps.actions.markSessionUnread(row.id),
          }
      return [
        { id: 'open', label: t('open'), onSelect: () => deps.actions.openSession(row.id) },
        { id: 'fork', label: t('fork'), onSelect: () => deps.actions.forkWithValidation(row.id) },
        { id: 'summarize', label: t('summarize'), onSelect: () => deps.actions.openGenerateForSession(row.id) },
        { id: 'as-context', label: t('asContext'), onSelect: () => deps.actions.copySessionMention(row) },
        markItem,
        { separator: true },
        { id: 'rename', label: t('rename'), onSelect: () => deps.actions.renameSession(row.id) },
        archived
          ? { id: 'unarchive', label: t('unarchive'), onSelect: () => deps.actions.unarchiveSession(row.id) }
          : { id: 'archive', label: t('archive'), onSelect: () => deps.actions.archiveSession(row.id) },
        { separator: true },
        { id: 'copy-id', label: t('copyId'), onSelect: () => deps.actions.copySessionId(row.id) },
      ]
    }

    function buildMenuItemsForKnowledge(deps, node) {
      const t = deps.t
      // UX v2: a placeholder card is not a real knowledge entry yet — only explain it.
      if (node?.pending === true) {
        return [
          {
            id: 'pending',
            label: t('toastKnowledgeGenerating'),
            onSelect: () => deps.ui.toast(t('toastKnowledgeGenerating')),
          },
        ]
      }
      return [
        { id: 'open', label: t('openKnowledge'), onSelect: () => deps.actions.openKnowledge(node.id) },
        { id: 'edit', label: t('editKnowledge'), onSelect: () => deps.actions.editKnowledge(node) },
        { id: 'summarize', label: t('summarize'), onSelect: () => deps.actions.openGenerateForKnowledge(node) },
        { id: 'as-context', label: t('asContext'), onSelect: () => deps.actions.copyKnowledgeMention(node) },
        { separator: true },
        { id: 'delete', label: t('deleteKnowledge'), danger: true, onSelect: () => deps.actions.deleteKnowledge(node) },
      ]
    }

    function shortcutTitleOf(deps, t) {
      const keys = deps?.shortcutState?.keys
      if (Array.isArray(keys) && keys.length > 0) return `${keys.join('')} — ${t('shortcutToggle')}`
      return t('shortcutToggle')
    }

    function makeMapPage(deps) {
      return function MapPage() {
        const { ctx, t, ui, mapData, prefsStore, actions } = deps
        const sessions = useServiceList(ctx, 'sessions', EMPTY_SESSIONS)
        const workspaces = useServiceList(ctx, 'workspaces', EMPTY_WORKSPACES)
        const panelInfo = usePanelInfo(ctx)
        const sessionStatusSnapshot = useSessionStatus(ctx)
        const waitingIds = useMemo(() => waitingSessionIdSet(sessionStatusSnapshot), [sessionStatusSnapshot])
        const prefs = useStore(prefsStore)
        const host = useStore(mapData.store)
        const unreadSnapshot = useStore(deps.unreadStore.store)
        const unreadIds = useMemo(() => new Set(unreadSnapshot.ids ?? []), [unreadSnapshot])
        const unreadCount = unreadSnapshot.count ?? 0
        const unreadById = unreadSnapshot.byId ?? {}
        // UX v2: knowledge unread (green dot) and client-only pending placeholders.
        const knowledgeUnreadSnapshot = useStore(deps.knowledgeUnreadStore.store)
        const knowledgeUnreadIds = useMemo(() => new Set(knowledgeUnreadSnapshot.ids ?? []), [knowledgeUnreadSnapshot])
        const pendingSnapshot = useStore(deps.pendingStore.store)
        const pendingKnowledge = pendingSnapshot.items ?? []
        // The map displays either the active session's workspace (default) or the one
        // pinned in the toolbar switcher (`host.displayRoot`). Pinning only affects the
        // map view; the app's active workspace/tree are untouched.
        const workspace = useMemo(
          () => resolveDisplayWorkspace(sessions, workspaces, ctx, host.displayRoot),
          [sessions, workspaces, ctx, host.displayRoot],
        )
        const workspaceItems = useMemo(
          () => (Array.isArray(workspaces.items) ? workspaces.items : []).filter((item) => item && typeof item.path === 'string'),
          [workspaces],
        )
        const workspaceRoot = workspace.item?.path
        const archivedIds = workspaces.archivedSessionIds ?? []
        const graph = useMemo(
          () =>
            buildGraph({
              sessions: Object.values(sessions.byId ?? {}),
              workspace: workspace.item ?? {},
              archivedSessionIds: archivedIds,
              currentSessionId: workspace.currentId,
              blankSessionLabel: t('blankSession'),
              waitingSessionIds: waitingIds,
              knowledge: host.knowledge,
              references: host.references,
              knowledgeLinks: host.knowledgeLinks,
              pendingKnowledge,
              pendingKnowledgeTitle: t('pendingKnowledgeTitle'),
              layout: { parents: host.layout?.parents ?? {}, forkParents: host.layout?.forkParents ?? {} },
              options: { showSubagents: prefs.showSubagents === true, showArchived: prefs.showArchived !== false },
            }),
          [
            sessions,
            workspace.item,
            workspace.currentId,
            archivedIds,
            waitingIds,
            host.knowledge,
            host.references,
            host.knowledgeLinks,
            host.layout?.parents,
            host.layout?.forkParents,
            pendingKnowledge,
            prefs.showSubagents,
            prefs.showArchived,
            t,
          ],
        )
        const savedNodes = host.layout?.nodes ?? {}
        const layout = useMemo(
          () => computeLayout(graph, { saved: savedNodes, cardW: CARD_W, cardH: CARD_H, xGap: GAP_X, yGap: GAP_Y }),
          [graph, savedNodes],
        )
        const [query, setQuery] = useState('')
        const [filter, setFilter] = useState(prefs.lastFilter ?? 'all')
        const [knowledgeHits, setKnowledgeHits] = useState(() => new Set())
        const [selectedKey, setSelectedKey] = useState(null)
        const filtered = useMemo(
          () => filterGraph(graph, { query, filter, knowledgeHits, unreadIds }),
          [graph, query, filter, knowledgeHits, unreadIds],
        )
        const viewRef = useRef({ x: 40, y: 40, zoom: 1 })
        const [viewVersion, setViewVersion] = useState(0)
        const [size, setSize] = useState({ w: 0, h: 0 })
        const containerRef = useRef(null)
        const canvasRef = useRef(null)
        const worldRef = useRef(null)
        const minimapRef = useRef(null)
        const spinnerLayerRef = useRef(null)
        const spinnerElsRef = useRef(new Map())
        const rafRef = useRef(0)
        // While panning, the canvas/world move every pointer event, but the culled card
        // list only refreshes when React re-renders. This rAF-coalesced tick refreshes
        // the visible set at most once per frame so cards entering the viewport appear
        // during the drag instead of on pointer-up.
        const panRefreshRef = useRef(0)
        const drawRef = useRef(() => {})
        const panRef = useRef(null)
        const dragRef = useRef(null)
        const interactedRef = useRef(false)
        // Which workspace the auto-focus effect last positioned. A workspace switch
        // re-arms the auto focus even after the user panned/zoomed (new requirement).
        const lastFocusRootRef = useRef(workspaceRoot)
        const [panning, setPanning] = useState(false)
        const [openSeq, setOpenSeq] = useState(0)
        const [dropTargetKey, setDropTargetKey] = useState(null)
        // Toolbar workspace dropdown (custom listbox so the current workspace can be
        // marked with a translucent light-blue row; native <option> styling is not
        // reliably rendered in the select popup on Windows).
        const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false)
        const workspacePickerRef = useRef(null)
        // path -> unread session count for ALL workspaces (fetched when the dropdown
        // opens via `map.unreadStates`; sidebar-style "N 条未读" labels in the menu).
        const [workspaceUnread, setWorkspaceUnread] = useState({})
        // bumped after a drag ends so the dragged card remounts and adopts the fresh
        // layout position (React would otherwise keep the inline drag coordinates).
        const [dragCommit, setDragCommit] = useState(0)
        const nodeCount = filtered.nodes.length

        const scheduleDraw = useCallback(() => {
          if (rafRef.current) return
          rafRef.current = requestAnimationFrame(() => {
            rafRef.current = 0
            drawRef.current()
          })
        }, [])

        const scheduleVisibleRefresh = useCallback(() => {
          if (panRefreshRef.current) return
          panRefreshRef.current = requestAnimationFrame(() => {
            panRefreshRef.current = 0
            setViewVersion((value) => value + 1)
          })
        }, [])

        useEffect(() => {
          return () => {
            if (panRefreshRef.current) cancelAnimationFrame(panRefreshRef.current)
            panRefreshRef.current = 0
          }
        }, [])

        const applyView = useCallback(
          (next, options = {}) => {
            viewRef.current = next
            deps.viewInfo.current = next
            const world = worldRef.current
            if (world) world.style.transform = `translate(${next.x}px, ${next.y}px) scale(${next.zoom})`
            scheduleDraw()
            if (!options.silent) setViewVersion((value) => value + 1)
            if (options.persist) mapData.saveViewport({ x: next.x, y: next.y, zoom: next.zoom })
          },
          [mapData, scheduleDraw],
        )

        // ---- live map controller (docs/usage.md#bring-in-existing-markdown)
        // The async 「增加已有知识」 pipeline lives in `actions` (it also runs while the
        // panel is closed), so the mounted map publishes the few gestures it needs:
        // select the new card, force a re-render and promote the zoom around the
        // right-click point. Cleanup clears it, so an unmounted map is never touched.
        useEffect(() => {
          deps.mapController.current = {
            getView: () => ({ ...viewRef.current }),
            getRect: () => {
              const node = containerRef.current
              if (!node || typeof node.getBoundingClientRect !== 'function') return null
              const rect = node.getBoundingClientRect()
              return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
            },
            selectKey: (key) => setSelectedKey(key ?? null),
            bump: () => setViewVersion((value) => value + 1),
            /**
             * The user right-clicked the canvas: a later `map.load` must not re-fit the
             * view (the auto-focus effect would move the new card off screen).
             */
            markInteracted: () => {
              interactedRef.current = true
            },
            /** Zoom to `target` keeping `point` (screen coords) pinned, below card mode only. */
            promoteZoom: (point, target) => {
              const rect = containerRef.current?.getBoundingClientRect?.()
              if (!rect) return null
              const px = Number.isFinite(point?.clientX) ? point.clientX - rect.left : undefined
              const py = Number.isFinite(point?.clientY) ? point.clientY - rect.top : undefined
              if (px === undefined || py === undefined) return null
              const next = promoteZoomAtAnchor(viewRef.current, { px, py }, { target })
              if (!next) return null
              interactedRef.current = true
              applyView(next)
              return next
            },
          }
          return () => {
            deps.mapController.current = null
          }
        }, [applyView, deps])

        // ---- load host data when the workspace changes / panel opens
        useEffect(() => {
          if (workspaceRoot) {
            mapData.load()
            mapData.refreshIndex()
          } else {
            mapData.load()
          }
        }, [workspaceRoot, mapData])

        // ---- a pinned display workspace that disappeared elsewhere (deleted/renamed)
        // must not leave the map on a stale/empty view: fall back to the active one.
        useEffect(() => {
          mapData.ensureDisplayRoot()
        }, [workspaceItems, mapData])

        // ---- flush a debounced layout write when the panel closes or the workspace changes
        // (P1-2: the pending write is bound to the old workspace anyway; flushing just
        // makes sure the last drag inside the 300ms window is not lost)
        useEffect(() => {
          return () => {
            void mapData.flushSave()
          }
        }, [workspaceRoot, mapData])

        // ---- delta polling: only while this panel is visible
        useEffect(() => {
          if (panelInfo.activePanelId !== PANEL_ID) return undefined
          let timer
          const tick = () => {
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
            mapData.pollDelta()
          }
          tick()
          timer = setInterval(tick, host.error ? Math.max(DELTA_INTERVAL_MS * 5, 15000) : DELTA_INTERVAL_MS)
          const onFocus = () => {
            if (Date.now() - (mapData.getSnapshot().loadedAt ?? 0) > 5000) mapData.pollDelta()
          }
          window.addEventListener('focus', onFocus)
          return () => {
            clearInterval(timer)
            window.removeEventListener('focus', onFocus)
          }
        }, [panelInfo.activePanelId, host.error, mapData])

        // ---- count panel opens so the view can re-center on every open
        useEffect(() => {
          if (panelInfo.activePanelId !== PANEL_ID) return
          // A fresh open re-arms the auto focus; once the user pans/zooms/drags we stop
          // touching the view until the next open.
          interactedRef.current = false
          setOpenSeq((value) => value + 1)
        }, [panelInfo.activePanelId])

        // ---- opening the map counts as reading the current session (docs §4.2;
        // idempotent: the Host write is debounced/deduplicated by the read tracker)
        useEffect(() => {
          if (panelInfo.activePanelId !== PANEL_ID) return
          deps.readTracker?.markCurrentRead?.()
        }, [panelInfo.activePanelId])

        // ---- knowledge body search (debounced RPC)
        useEffect(() => {
          if (!workspaceRoot) return undefined
          const trimmed = query.trim()
          if (trimmed.length === 0) {
            setKnowledgeHits(new Set())
            return undefined
          }
          let cancelled = false
          const timer = setTimeout(async () => {
            try {
              const value = await deps.rpc.call('knowledge.search', { workspaceRoot, query: trimmed }, { timeoutMs: HOST_TIMEOUT_MS })
              if (cancelled) return
              const hits = Array.isArray(value?.hits) ? value.hits : []
              setKnowledgeHits(new Set(hits.map((hit) => hit.id).filter((id) => typeof id === 'string')))
            } catch {
              /* search is best-effort */
            }
          }, 250)
          return () => {
            cancelled = true
            clearTimeout(timer)
          }
        }, [query, workspaceRoot, deps.rpc])

        // ---- canvas resize
        useEffect(() => {
          const node = containerRef.current
          if (!node) return undefined
          const measure = () => {
            const rect = node.getBoundingClientRect()
            setSize({ w: Math.max(1, rect.width), h: Math.max(1, rect.height) })
          }
          measure()
          const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
          observer?.observe(node)
          if (!observer) window.addEventListener('resize', measure)
          return () => {
            observer?.disconnect()
            window.removeEventListener('resize', measure)
          }
        }, [])

        // ---- toolbar workspace dropdown: close on outside click / Escape / switch
        useEffect(() => {
          if (!workspaceMenuOpen) return undefined
          const onPointerDown = (event) => {
            const node = workspacePickerRef.current
            if (node && typeof node.contains === 'function' && node.contains(event.target)) return
            setWorkspaceMenuOpen(false)
          }
          const onKeyDown = (event) => {
            if (event.key === 'Escape') setWorkspaceMenuOpen(false)
          }
          window.addEventListener('pointerdown', onPointerDown, true)
          window.addEventListener('keydown', onKeyDown)
          return () => {
            window.removeEventListener('pointerdown', onPointerDown, true)
            window.removeEventListener('keydown', onKeyDown)
          }
        }, [workspaceMenuOpen])

        // A workspace switch always closes the dropdown (the row click closes it too).
        useEffect(() => {
          setWorkspaceMenuOpen(false)
        }, [workspaceRoot])

        // ---- per-workspace unread counts for the dropdown ------------------------
        // One read-only Host call returns the unread sidecar sections of every
        // workspace; the same pure `computeUnreadSessions` used by the map/tree then
        // turns them into sidebar-style "N 条未读" labels. Refetched on every open so
        // switching to a workspace immediately reflects the latest read state.
        useEffect(() => {
          if (!workspaceMenuOpen || workspaceItems.length === 0) return undefined
          let cancelled = false
          const roots = workspaceItems.map((item) => item.path)
          void (async () => {
            try {
              const value = await deps.rpc.call('map.unreadStates', { workspaces: roots }, { timeoutMs: HOST_TIMEOUT_MS })
              if (cancelled) return
              const states = value && typeof value.states === 'object' && value.states !== null ? value.states : {}
              const byId = sessions.byId ?? {}
              const counts = {}
              for (const item of workspaceItems) {
                const snapshot = states[item.path]
                // `initialized=false`: the plugin never managed this workspace, so
                // there is no baseline/read history — show no badge instead of
                // counting the entire history as unread.
                if (!snapshot || snapshot.initialized !== true) continue
                const rows = (Array.isArray(item.sessionIds) ? item.sessionIds : [])
                  .map((sessionId) => byId[sessionId])
                  .filter(Boolean)
                const unread = computeUnreadSessions({
                  sessions: rows,
                  activity: snapshot.activity,
                  reads: snapshot.reads,
                  manualUnread: snapshot.manualUnread,
                  baselineAt: snapshot.unreadBaselineAt,
                  currentSessionId: workspace.currentId,
                  showSubagents: prefs.showSubagents === true,
                  showArchived: prefs.showArchived !== false,
                  archivedSessionIds: workspaces.archivedSessionIds ?? [],
                })
                counts[item.path] = unread.count
              }
              setWorkspaceUnread(counts)
            } catch {
              if (!cancelled) setWorkspaceUnread({})
            }
          })()
          return () => {
            cancelled = true
          }
        }, [workspaceMenuOpen, workspaceItems, sessions, prefs.showSubagents, prefs.showArchived, workspaces.archivedSessionIds, workspace.currentId, deps.rpc])

        // ---- auto focus: every map open and every workspace switch re-arms it.
        // Rule (2026-11-08, updated):
        //   * displayed workspace == active workspace → the CURRENT SESSION card is
        //     CENTRED (50%/50%) and zoomed to its two-hop neighbourhood;
        //   * displayed workspace != active workspace (toolbar pin) → the WORKSPACE
        //     ROOT card at 50% - 30% (left of centre), vertically centred, with the
        //     whole graph fitted into the canvas area to the right of that anchor.
        // The persisted viewport is intentionally not restored.
        useEffect(() => {
          // A workspace switch re-arms the auto focus even after manual pan/zoom.
          if (lastFocusRootRef.current !== workspaceRoot) {
            lastFocusRootRef.current = workspaceRoot
            interactedRef.current = false
          }
          if (!size.w || !size.h) return
          if (!layout.bounds || layout.bounds.empty) return
          if (host.loading) return
          if (interactedRef.current) return

          const anchorY = size.h * 0.5
          const currentKey = workspace.currentId ? `session:${workspace.currentId}` : undefined
          const currentPos = workspace.pinned === true ? undefined : currentKey ? layout.positions[currentKey] : undefined

          if (currentPos) {
            const layoutKids = graph.layoutChildrenOf ?? graph.childrenOf
            const adjacency = new Map()
            const link = (a, b) => {
              if (typeof a !== 'string' || typeof b !== 'string' || a === b) return
              const list = adjacency.get(a)
              if (list === undefined) adjacency.set(a, [b])
              else if (!list.includes(b)) list.push(b)
            }
            for (const [child, parent] of graph.parentOf) {
              link(parent, child)
              link(child, parent)
            }
            for (const [parent, kids] of layoutKids) {
              for (const kid of kids) {
                link(parent, kid)
                link(kid, parent)
              }
            }
            for (const edge of graph.edges) if (edge.kind === 'reference') {
              link(edge.from, edge.to)
              link(edge.to, edge.from)
            }

            // two hops around the current session
            const focusKey = currentKey
            const ring = new Set([focusKey])
            let frontier = [focusKey]
            for (let depth = 0; depth < 2; depth += 1) {
              const next = []
              for (const key of frontier) {
                // the synthetic root card is a visible anchor but not a hub: expanding
                // through it would pull every top-level session into the two-ring fit.
                if (key === ROOT_KEY) continue
                for (const neighbour of adjacency.get(key) ?? []) {
                  if (ring.has(neighbour)) continue
                  ring.add(neighbour)
                  next.push(neighbour)
                }
              }
              frontier = next
            }
            const cx = currentPos.x + CARD_W / 2
            const cy = currentPos.y + CARD_H / 2
            let maxDx = 0
            let maxDy = 0
            for (const key of ring) {
              const position = layout.positions[key]
              if (!position) continue
              maxDx = Math.max(maxDx, Math.abs(position.x + CARD_W / 2 - cx))
              maxDy = Math.max(maxDy, Math.abs(position.y + CARD_H / 2 - cy))
            }
            const pad = 96
            // never drop below the card-rendering threshold: below it the map only draws
            // dots, which defeats "show the surrounding two rings as cards".
            const zoom = clamp(
              Math.min(
                (size.w / 2 - pad) / Math.max(maxDx, CARD_W / 2),
                (size.h / 2 - pad) / Math.max(maxDy, CARD_H / 2),
              ),
              Math.max(OVERVIEW_ZOOM + 0.02, MIN_ZOOM),
              1.05,
            )
            applyView(
              {
                x: size.w * 0.5 - cx * zoom,
                y: anchorY - cy * zoom,
                zoom,
              },
              { persist: false },
            )
            return
          }

          // Foreign workspace (or the current session has no card): anchor the
          // workspace root left of centre and fit the graph into the remaining area.
          const rootPos = layout.positions[ROOT_KEY]
          if (!rootPos) {
            applyView(fitViewport(layout.bounds, size.w, size.h), { persist: false })
            return
          }
          const rootCx = rootPos.x + CARD_W / 2
          const rootCy = rootPos.y + CARD_H / 2
          const bounds = layout.bounds
          const anchorX = size.w * (0.5 - VIEW_ROOT_SHIFT)
          const pad = 96
          const leftExtent = Math.max(rootCx - bounds.x, CARD_W / 2)
          const rightExtent = Math.max(bounds.x + bounds.width - rootCx, CARD_W / 2)
          const heightExtent = Math.max(bounds.height, CARD_H)
          const zoom = clamp(
            Math.min(
              (anchorX - pad) / leftExtent,
              (size.w - anchorX - pad) / rightExtent,
              (size.h - pad * 2) / heightExtent,
            ),
            Math.max(OVERVIEW_ZOOM + 0.02, MIN_ZOOM),
            1.05,
          )
          applyView(
            {
              x: anchorX - rootCx * zoom,
              y: anchorY - rootCy * zoom,
              zoom,
            },
            { persist: false },
          )
        }, [
          size.w,
          size.h,
          layout.bounds,
          layout.positions,
          workspaceRoot,
          workspace.currentId,
          workspace.pinned,
          openSeq,
          host.loadSeq,
          host.loading,
          graph,
          applyView,
        ])

        // ---- keep world transform in sync after re-renders
        useEffect(() => {
          const world = worldRef.current
          if (world) world.style.transform = `translate(${viewRef.current.x}px, ${viewRef.current.y}px) scale(${viewRef.current.zoom})`
        }, [size.w, size.h])

        // ---- wheel zoom (native listener: React wheel handlers are passive)
        useEffect(() => {
          const node = containerRef.current
          if (!node) return undefined
          const onWheel = (event) => {
            event.preventDefault()
            interactedRef.current = true
            const rect = node.getBoundingClientRect()
            const px = event.clientX - rect.left
            const py = event.clientY - rect.top
            const view = viewRef.current
            const factor = Math.exp(-event.deltaY * 0.0015)
            const zoom = clamp(view.zoom * factor, MIN_ZOOM, MAX_ZOOM)
            const wx = (px - view.x) / view.zoom
            const wy = (py - view.y) / view.zoom
            applyView({ x: px - wx * zoom, y: py - wy * zoom, zoom })
          }
          node.addEventListener('wheel', onWheel, { passive: false })
          return () => node.removeEventListener('wheel', onWheel)
        }, [applyView])

        // ---- right-click on empty canvas → 「增加已有知识」 (docs/usage.md#bring-in-existing-markdown)
        // Only the blank canvas opens OUR menu: cards keep their own card menu, and the
        // minimap / toolbar / overview spinner layer are not canvas background either.
        // The listener is removed in the effect cleanup (no leaked handlers on HMR).
        useEffect(() => {
          const node = containerRef.current
          if (!node || typeof node.addEventListener !== 'function') return undefined
          const onContextMenu = (event) => {
            const target = event.target
            if (target && typeof target.closest === 'function') {
              if (target.closest('[data-dsm-card]')) return
              if (target.closest('.dsm-minimap') || target.closest('[data-dsm-minimap]')) return
              if (target.closest('[data-dsm-overview-spinners]')) return
              if (target.closest('.dsm-overview-spinner')) return
              if (target.closest('.dsm-map-toolbar') || target.closest('[data-dsm-toolbar]')) return
              if (target.closest('.dsm-map-loading')) return
            }
            event.preventDefault()
            if (typeof event.stopPropagation === 'function') event.stopPropagation()
            actions.openCanvasMenu({ x: event.clientX, y: event.clientY })
          }
          node.addEventListener('contextmenu', onContextMenu)
          return () => node.removeEventListener('contextmenu', onContextMenu)
        }, [actions])

        // ---- panning / drag / double click on the canvas
        useEffect(() => {
          const node = containerRef.current
          if (!node) return undefined
          const onPointerDown = (event) => {
            if (event.button !== 0) return
            const target = event.target
            if (target && typeof target.closest === 'function' && target.closest('[data-dsm-card]')) return
            // A double-click on the canvas selects an empty text node; dragging that
            // selection started a NATIVE drag (ghost image) which cancelled our
            // pointer pan (dragstart → pointercancel). Prevent selection up-front and
            // clear any selection left by a previous double-click.
            event.preventDefault()
            const selection = typeof window.getSelection === 'function' ? window.getSelection() : null
            if (selection && selection.rangeCount > 0) selection.removeAllRanges()
            interactedRef.current = true
            panRef.current = {
              startX: event.clientX,
              startY: event.clientY,
              view: { ...viewRef.current },
              moved: false,
              pointerId: event.pointerId,
            }
            node.setPointerCapture?.(event.pointerId)
            setPanning(true)
          }
          const onPointerMove = (event) => {
            const pan = panRef.current
            if (!pan) return
            const dx = event.clientX - pan.startX
            const dy = event.clientY - pan.startY
            if (!pan.moved && Math.abs(dx) + Math.abs(dy) > 3) pan.moved = true
            applyView({ x: pan.view.x + dx, y: pan.view.y + dy, zoom: pan.view.zoom }, { silent: true })
            // re-cull immediately (next frame) so cards scrolling into view render now
            scheduleVisibleRefresh()
          }
          const onPointerUp = (event) => {
            const pan = panRef.current
            panRef.current = null
            setPanning(false)
            if (!pan) return
            if (pan.moved) {
              applyView({ ...viewRef.current }, { persist: false })
              setViewVersion((value) => value + 1)
            } else if (viewRef.current.zoom < OVERVIEW_ZOOM) {
              const rect = node.getBoundingClientRect()
              const px = event.clientX - rect.left
              const py = event.clientY - rect.top
              const hit = hitTestNode(px, py, layout.positions, filtered.keys, viewRef.current, CARD_W, CARD_H)
              if (hit) {
                const pos = layout.positions[hit]
                if (pos) {
                  const zoom = 0.95
                  interactedRef.current = true
                  const next = { x: size.w / 2 - (pos.x + CARD_W / 2) * zoom, y: size.h / 2 - (pos.y + CARD_H / 2) * zoom, zoom }
                  applyView(next)
                  setSelectedKey(hit)
                }
              }
            }
          }
          const onDoubleClick = (event) => {
            const target = event.target
            if (target && typeof target.closest === 'function' && target.closest('[data-dsm-card]')) return
            const rect = node.getBoundingClientRect()
            const px = event.clientX - rect.left
            const py = event.clientY - rect.top
            zoomAt(px, py, 1.7)
          }
          // Belt and braces: never let a native HTML5 drag start inside the map (it
          // cancels pointer capture and turns the pan into an OS drag ghost).
          const onDragStart = (event) => event.preventDefault()
          node.addEventListener('pointerdown', onPointerDown)
          node.addEventListener('pointermove', onPointerMove)
          node.addEventListener('pointerup', onPointerUp)
          node.addEventListener('pointercancel', onPointerUp)
          node.addEventListener('dblclick', onDoubleClick)
          node.addEventListener('dragstart', onDragStart)
          return () => {
            node.removeEventListener('pointerdown', onPointerDown)
            node.removeEventListener('pointermove', onPointerMove)
            node.removeEventListener('pointerup', onPointerUp)
            node.removeEventListener('pointercancel', onPointerUp)
            node.removeEventListener('dblclick', onDoubleClick)
            node.removeEventListener('dragstart', onDragStart)
          }
        }, [applyView, scheduleVisibleRefresh, filtered.keys, layout.positions, size.w, size.h])

        const zoomAt = useCallback(
          (px, py, factor) => {
            interactedRef.current = true
            const view = viewRef.current
            const zoom = clamp(view.zoom * factor, MIN_ZOOM, MAX_ZOOM)
            const wx = (px - view.x) / view.zoom
            const wy = (py - view.y) / view.zoom
            applyView({ x: px - wx * zoom, y: py - wy * zoom, zoom })
          },
          [applyView],
        )

        // ---- visible cards (viewport culling + cap) + LOD
        const drawKeys = filtered.keys
        const positions = layout.positions
        // UX v2: expose the live card positions so an async generation completion can
        // hand the placeholder's slot to the saved knowledge node (no card jump).
        useEffect(() => {
          deps.livePositions.current = positions
        }, [positions])
        // Canvas 「增加已有知识」: the placement pipeline needs the live graph (node kinds,
        // titles and manual-parent state) to pick the nearest card as the default parent.
        useEffect(() => {
          deps.liveGraph.current = graph
          return () => {
            if (deps.liveGraph.current === graph) deps.liveGraph.current = null
          }
        }, [graph])
        const visibleCards = useMemo(() => {
          if (!size.w || !size.h) return []
          if (viewRef.current.zoom < OVERVIEW_ZOOM) return []
          const rect = worldRectOf(viewRef.current, size.w, size.h, 240)
          const result = []
          for (const node of filtered.nodes) {
            const position = positions[node.key]
            if (!position) continue
            if (!isRectVisible(rect, position)) continue
            result.push(node)
            if (result.length >= MAX_CARDS) break
          }
          return result
          // viewVersion participates so panning re-evaluates the visible set
        }, [filtered.nodes, positions, size.w, size.h, viewVersion])

        const selectedNode = selectedKey ? graph.byKey.get(selectedKey) : undefined

        // ---- overview spinner overlay
        // AI-running sessions reuse the native 14px `.dsm-status-spinner` (same SVG and
        // `dsm-status-spin` CSS animation as the sidebar tree / map card) as a DOM layer
        // above the canvas. drawNow passes the current screen-space dot centres on every
        // frame (pan/zoom/status change); elements are keyed by node key so only left/top
        // move, and sessions that stopped running are removed. `[]` clears card mode.
        const syncOverviewSpinners = useCallback((items) => {
          const layer = spinnerLayerRef.current
          if (!layer) return
          const elements = spinnerElsRef.current
          const active = new Set()
          for (const item of items) {
            active.add(item.key)
            let element = elements.get(item.key)
            if (!element) {
              element = document.createElement('span')
              element.className = 'dsm-overview-spinner'
              element.setAttribute('data-dsm-overview-spinner', '')
              element.setAttribute('data-dsm-session-id', item.sessionId)
              element.setAttribute('aria-hidden', 'true')
              element.innerHTML = OVERVIEW_SPINNER_HTML
              elements.set(item.key, element)
            }
            // re-attach if React replaced the layer node (same MapPage instance)
            if (element.parentNode !== layer) layer.appendChild(element)
            element.style.left = `${item.cx}px`
            element.style.top = `${item.cy}px`
          }
          for (const [key, element] of elements) {
            if (active.has(key)) continue
            element.remove()
            elements.delete(key)
          }
        }, [])

        // ---- canvas edge layer
        const drawNow = useCallback(() => {
          const canvas = canvasRef.current
          if (!canvas) return
          const cssW = canvas.clientWidth
          const cssH = canvas.clientHeight
          if (!cssW || !cssH) return
          const dpr = Math.max(1, window.devicePixelRatio || 1)
          const targetW = Math.round(cssW * dpr)
          const targetH = Math.round(cssH * dpr)
          if (canvas.width !== targetW || canvas.height !== targetH) {
            canvas.width = targetW
            canvas.height = targetH
          }
          const g = canvas.getContext('2d')
          if (!g) return
          g.setTransform(dpr, 0, 0, dpr, 0, 0)
          g.clearRect(0, 0, cssW, cssH)
          const view = viewRef.current
          const zoom = view.zoom
          const colors = readCanvasColors(canvas)
          const sx = (x) => x * zoom + view.x
          const sy = (y) => y * zoom + view.y
          const pad = 160
          const inside = (px, py) => px >= -pad && px <= cssW + pad && py >= -pad && py <= cssH + pad
          const overviewMode = zoom < OVERVIEW_ZOOM || filtered.nodes.length > 5000
          const drawEdge = (edge, color, options) => {
            const fromPos = positions[edge.from]
            const toPos = positions[edge.to]
            if (!fromPos || !toPos) return
            if (!drawKeys.has(edge.to)) return
            if (edge.from !== ROOT_KEY && !drawKeys.has(edge.from)) return
            // A session moved into a continuation chain keeps its semantic root edge,
            // but the root card only draws its real layout children (depth 1).
            if (edge.kind === 'root' && (layout.depths.get(edge.to) ?? 0) !== 1) return
            let start
            let end
            if (overviewMode) {
              // In overview the cards are dots: measure the edge between dot centres and
              // inset it by each dot radius instead of using the (invisible) card boxes.
              const fromCenter = { x: sx(fromPos.x + CARD_W / 2), y: sy(fromPos.y + CARD_H / 2) }
              const toCenter = { x: sx(toPos.x + CARD_W / 2), y: sy(toPos.y + CARD_H / 2) }
              if (!inside(fromCenter.x, fromCenter.y) && !inside(toCenter.x, toCenter.y)) return
              const segment = overviewEdgeSegment(
                fromCenter,
                toCenter,
                overviewRadiusOf(graph.byKey.get(edge.from)),
                overviewRadiusOf(graph.byKey.get(edge.to)),
              )
              drawArrow(g, segment.start, segment.end, color, options)
              return
            }
            if (edge.kind === 'reference') {
              // Reference edges are horizontal links, while their persisted direction is
              // "citing session -> cited session" (new -> old). Draw them from the left
              // card's right edge to the right card's left edge, without an arrowhead, so
              // a continuation chain reads naturally old -> new even though the edge kind
              // stays `reference` (B: layout-only).
              const leftPos = fromPos.x <= toPos.x ? fromPos : toPos
              const rightPos = fromPos.x <= toPos.x ? toPos : fromPos
              start = { x: sx(leftPos.x + CARD_W), y: sy(leftPos.y + CARD_H / 2) }
              end = { x: sx(rightPos.x), y: sy(rightPos.y + CARD_H / 2) }
              if (!inside(start.x, start.y) && !inside(end.x, end.y)) return
            } else if (edge.kind === 'root' || edge.kind === 'manual') {
              // Parent-child relations that come from the workspace root or a manual
              // attach are drawn as gray dashed lines (no arrowheads) in the same style.
              start = { x: sx(fromPos.x + CARD_W), y: sy(fromPos.y + CARD_H / 2) }
              end = { x: sx(toPos.x), y: sy(toPos.y + CARD_H / 2) }
              if (!inside(start.x, start.y) && !inside(end.x, end.y)) return
            } else {
              start = { x: sx(fromPos.x + CARD_W), y: sy(fromPos.y + CARD_H / 2) }
              end = { x: sx(toPos.x), y: sy(toPos.y + CARD_H / 2) }
              if (!inside(start.x, start.y) && !inside(end.x, end.y)) return
            }
            drawArrow(g, start, end, color, options)
          }
          // parent-child structure first: workspace root + manual attach are gray dashed
          for (const edge of filtered.edges)
            if (edge.kind === 'root' || edge.kind === 'manual')
              drawEdge(edge, colors.root, { dashed: true, width: 1.3, bend: 0, noArrow: true })
          // fork / knowledge / reference (reference drawn on top and bent so it is
          // never hidden behind an overlapping knowledge edge)
          // fork edges: native `parentId` lineage is solid; lineage recorded by the
          // plugin itself (platform 0.2.2 dropped `parentSession`) is dashed so the
          // two sources stay distinguishable. See docs/architecture.md#compatibility.
          for (const edge of filtered.edges)
            if (edge.kind === 'fork') drawEdge(edge, colors.fork, { width: 1.6, dashed: edge.recorded === true })
          for (const edge of filtered.edges) if (edge.kind === 'knowledge') drawEdge(edge, colors.knowledge, { width: 1.7 })
          for (const edge of filtered.edges)
            if (edge.kind === 'reference') drawEdge(edge, colors.reference, { dashed: true, width: 1.5, bend: -14, noArrow: true })
          if (overviewMode) {
            // Titles stay visible at overview zoom; deeper nodes claim the preferred
            // right-side anchor first, parents fall back to above/below on collision.
            g.font = '11px system-ui, -apple-system, "Segoe UI", sans-serif'
            const frame = computeOverviewFrame({
              nodes: filtered.nodes,
              positions,
              depths: layout.depths,
              view,
              size: { w: cssW, h: cssH },
              measure: (text) => g.measureText(text).width,
            })
            const spinnerItems = []
            for (const dot of frame.dots) {
              // Session dots follow the same state language as the tree/cards
              //: idle = tertiary grey, done(待读) = success green, warning =
              // warn amber; ongoing is a DOM spinner overlay, so the canvas dot is
              // skipped (a grey dot would peek out of the spinner centre).
              if (dot.kind === 'root') {
                // the workspace root stays a slightly larger square so it reads as an anchor
                g.beginPath()
                g.rect(dot.cx - dot.r, dot.cy - dot.r, dot.r * 2, dot.r * 2)
                g.fillStyle = colors.brand
                g.globalAlpha = 1
                g.fill()
                continue
              }
              if (dot.node.archived) {
                // archived keeps the pre-existing muted + 0.55 alpha look (no status)
                g.beginPath()
                g.arc(dot.cx, dot.cy, dot.r, 0, Math.PI * 2)
                g.fillStyle = colors.muted
                g.globalAlpha = 0.55
                g.fill()
                g.globalAlpha = 1
                continue
              }
              if (dot.kind === 'knowledge') {
                // knowledge is not a session status (keeps its own accent colour)
                g.beginPath()
                g.arc(dot.cx, dot.cy, dot.r, 0, Math.PI * 2)
                g.fillStyle = colors.knowledge
                g.globalAlpha = 1
                g.fill()
                continue
              }
              const statusEntry =
                sessionStatusSnapshot && typeof sessionStatusSnapshot.get === 'function'
                  ? sessionStatusSnapshot.get(dot.node.id)
                  : undefined
              const visual = overviewSessionVisual(statusEntry, { unread: unreadIds.has(dot.node.id) })
              if (visual.marker === 'spinner') {
                spinnerItems.push({ key: dot.key, sessionId: dot.node.id, cx: dot.cx, cy: dot.cy })
                continue
              }
              g.beginPath()
              g.arc(dot.cx, dot.cy, visual.radius, 0, Math.PI * 2)
              g.fillStyle = colors[visual.colorKey]
              g.globalAlpha = 1
              g.fill()
            }
            syncOverviewSpinners(spinnerItems)
            g.fillStyle = colors.text
            for (const label of frame.labels) {
              g.textAlign = label.align
              g.textBaseline = label.baseline
              g.fillText(label.text, label.x, label.y)
            }
            g.textAlign = 'left'
            g.textBaseline = 'alphabetic'
          } else {
            // card mode: no overview dots, so the overlay must be empty
            syncOverviewSpinners([])
          }
        }, [filtered.edges, filtered.nodes, drawKeys, layout.depths, positions, sessionStatusSnapshot, unreadIds, syncOverviewSpinners])

        useEffect(() => {
          drawRef.current = drawNow
          scheduleDraw()
        }, [drawNow, scheduleDraw, viewVersion, size.w, size.h])

        // ---- minimap (>80 nodes)
        const showMinimap = viewRef.current.zoom < OVERVIEW_ZOOM ? filtered.nodes.length > 30 : filtered.nodes.length > 80
        useEffect(() => {
          const canvas = minimapRef.current
          if (!canvas || !showMinimap) return
          const cssW = canvas.clientWidth
          const cssH = canvas.clientHeight
          if (!cssW || !cssH) return
          const dpr = Math.max(1, window.devicePixelRatio || 1)
          if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
            canvas.width = Math.round(cssW * dpr)
            canvas.height = Math.round(cssH * dpr)
          }
          const g = canvas.getContext('2d')
          if (!g) return
          g.setTransform(dpr, 0, 0, dpr, 0, 0)
          g.clearRect(0, 0, cssW, cssH)
          const bounds = layout.bounds
          if (!bounds || bounds.empty) return
          const scale = Math.min((cssW - 12) / Math.max(1, bounds.width), (cssH - 12) / Math.max(1, bounds.height))
          const offsetX = (cssW - bounds.width * scale) / 2 - bounds.x * scale
          const offsetY = (cssH - bounds.height * scale) / 2 - bounds.y * scale
          const colors = readCanvasColors(canvas)
          for (const node of filtered.nodes) {
            const pos = positions[node.key]
            if (!pos) continue
            g.beginPath()
            g.arc(offsetX + (pos.x + CARD_W / 2) * scale, offsetY + (pos.y + CARD_H / 2) * scale, 1.8, 0, Math.PI * 2)
            g.fillStyle = node.kind === 'knowledge' ? colors.knowledge : node.archived ? colors.muted : colors.session
            g.fill()
          }
          const rect = worldRectOf(viewRef.current, size.w, size.h, 0)
          g.strokeStyle = colors.brand
          g.lineWidth = 1
          g.strokeRect(
            offsetX + Math.max(0, rect.x0) * scale,
            offsetY + Math.max(0, rect.y0) * scale,
            Math.max(6, (rect.x1 - rect.x0) * scale),
            Math.max(6, (rect.y1 - rect.y0) * scale),
          )
        }, [showMinimap, filtered.nodes, positions, layout.bounds, size.w, size.h, viewVersion])

        const fitAll = useCallback(
          (keys) => {
            if (!size.w || !size.h) return
            interactedRef.current = true
            let subset = null
            if (keys && keys.size > 0) {
              subset = {}
              for (const key of keys) if (positions[key]) subset[key] = positions[key]
            }
            const bounds = subset ? boundsOfPositions(subset) : layout.bounds
            if (!bounds || bounds.empty) return
            applyView(fitViewport(bounds, size.w, size.h), { persist: false })
          },
          [applyView, layout.bounds, positions, size.w, size.h],
        )

        // auto-fit when a search/filter produces hits
        useEffect(() => {
          if (!query.trim() && filter === 'all') return
          if (filtered.nodes.length === 0) return
          if (!size.w || !size.h) return
          const timer = setTimeout(() => {
            const keys = new Set(filtered.nodes.map((node) => node.key))
            fitAll(keys)
          }, 120)
          return () => clearTimeout(timer)
        }, [query, filter, filtered.nodes, size.w, size.h, fitAll])

        const openNode = useCallback(
          (node) => {
            if (!node) return
            // UX v2: a generating placeholder has nothing to read yet (spec §2).
            if (node.pending === true) {
              ui.toast(t('toastKnowledgeGenerating'))
              return
            }
            if (node.kind === 'session') actions.openSession(node.id)
            else actions.openKnowledge(node.id)
          },
          [actions, ui, t],
        )

        const startCardDrag = useCallback(
          (event, node) => {
            if (event.button !== 0) return
            if (node.kind === 'root') return
            // Placeholders are client-only: they have no persisted layout slot.
            if (node.pending === true) return
            interactedRef.current = true
            const target = event.target
            if (target && typeof target.closest === 'function' && target.closest('.dsm-card-action')) return
            const position = positions[node.key]
            if (!position) return
            event.stopPropagation()
            const element = event.currentTarget
            try {
              element.setPointerCapture?.(event.pointerId)
            } catch {
              /* pointer capture is best effort */
            }
            const startX = event.clientX
            const startY = event.clientY
            const originX = position.x
            const originY = position.y
            const zoom = viewRef.current.zoom
            const layoutKids = graph.layoutChildrenOf ?? graph.childrenOf
            // A node can be re-parented when its current parent is not native lineage:
            // top-level nodes (parent = workspace root) and nodes the user attached by
            // hand (parent = manual attach). Native fork/knowledge parents are real
            // session lineage and stay fixed.
            const hasManualParent = graph.manualParent?.has(node.key) === true
            const nativeParent = graph.parentOf.get(node.key)
            const attachable = isCardAttachable(node, { nativeParent, hasManualParent })
            const descendants = new Set()
            const markDescendants = (key) => {
              for (const kidKey of layoutKids.get(key) ?? []) {
                if (descendants.has(kidKey)) continue
                descendants.add(kidKey)
                markDescendants(kidKey)
              }
            }
            markDescendants(node.key)
            const hitAttachTarget = (clientX, clientY) => {
              if (!attachable) return null
              // Hit-test the rendered cards in screen coordinates: the dragged card
              // itself is excluded, so the remaining rects tell us what the pointer is
              // hovering over regardless of transforms / pointer capture.
              const cards = document.querySelectorAll('[data-dsm-card]')
              let best = null
              for (const other of cards) {
                const targetKey = other.getAttribute('data-dsm-node-key')
                if (!targetKey || targetKey === node.key) continue
                // dropping on the root card means "move back under the workspace root"
                if (targetKey !== ROOT_KEY) {
                  if (descendants.has(targetKey)) continue
                  if (!graph.byKey.has(targetKey)) continue
                }
                const rect = other.getBoundingClientRect()
                const pad = 24
                if (
                  clientX < rect.left - pad ||
                  clientX > rect.right + pad ||
                  clientY < rect.top - pad ||
                  clientY > rect.bottom + pad
                ) {
                  continue
                }
                const cx = rect.left + rect.width / 2
                const cy = rect.top + rect.height / 2
                const distance = (clientX - cx) * (clientX - cx) + (clientY - cy) * (clientY - cy)
                if (best === null || distance < best.distance) best = { key: targetKey, distance }
              }
              return best ? best.key : null
            }
            let moved = false
            let live = { x: originX, y: originY }
            let attachTarget = null
            const move = (moveEvent) => {
              const dx = (moveEvent.clientX - startX) / zoom
              const dy = (moveEvent.clientY - startY) / zoom
              if (!moved && Math.abs(dx) + Math.abs(dy) > 3) moved = true
              if (!moved) return
              live = { x: Math.round(originX + dx), y: Math.round(originY + dy) }
              element.style.left = `${live.x}px`
              element.style.top = `${live.y}px`
              const nextTarget = hitAttachTarget(moveEvent.clientX, moveEvent.clientY)
              if (nextTarget !== attachTarget) {
                attachTarget = nextTarget
                setDropTargetKey(nextTarget)
              }
              dragRef.current = { key: node.key, position: live }
              scheduleDraw()
            }
            const finish = (finishEvent) => {
              void finishEvent
              window.removeEventListener('pointermove', move, true)
              window.removeEventListener('pointerup', finish, true)
              window.removeEventListener('pointercancel', finish, true)
              dragRef.current = null
              setDropTargetKey(null)
              // Only a real drag remounts the card. A plain click must keep the same DOM
              // node so the browser can still synthesize `dblclick` on the card (a remount
              // between the two clicks retargets dblclick to the canvas and breaks
              // double-click-to-open).
              if (moved) setDragCommit((value) => value + 1)
              if (moved && attachTarget) {
                if (attachTarget === ROOT_KEY) {
                  // dropped on the root card: detach a hand-attached node back to the root
                  if (hasManualParent) {
                    mapData.setManualParent(node.key, null)
                    ui.toast(t('detachToast'))
                    setViewVersion((value) => value + 1)
                    return
                  }
                } else {
                  // manual attach/re-parent: the dragged node becomes a child of the
                  // target node (gray dashed parent-child line, layout recomputes)
                  mapData.setManualParent(node.key, attachTarget)
                  const parentTitle = graph.byKey.get(attachTarget)?.title ?? ''
                  ui.toast(t(hasManualParent ? 'reparentToast' : 'attachToast', { title: parentTitle }))
                  setViewVersion((value) => value + 1)
                  return
                }
              }
              if (moved) {
                mapData.queueSaveNode(node.key, { x: live.x, y: live.y })
                setViewVersion((value) => value + 1)
              } else {
                setSelectedKey(node.key)
              }
            }
            // Window-level listeners keep the gesture alive even when the pointer leaves
            // the card (pointer capture is best-effort and not available in every shell).
            window.addEventListener('pointermove', move, true)
            window.addEventListener('pointerup', finish, true)
            window.addEventListener('pointercancel', finish, true)
          },
          [mapData, positions, scheduleDraw, graph, filtered.nodes, viewRef, setDropTargetKey, ui, t, setViewVersion],
        )

        // drag positions are reflected in draw positions via dragRef override
        useEffect(() => {
          const draw = drawRef.current
          drawRef.current = () => {
            const drag = dragRef.current
            if (drag && positions[drag.key]) {
              const original = positions[drag.key]
              positions[drag.key] = drag.position
              try {
                draw()
              } finally {
                positions[drag.key] = original
              }
            } else {
              draw()
            }
          }
        }, [drawNow, positions])

        // ---- collapse (tidy tree only occupies its own slot; the flag is persisted with the position)
        const isCollapsed = (key) => Boolean(savedNodes[key]?.collapsed)
        const toggleCollapseNode = useCallback(
          (node) => {
            const position = positions[node.key]
            if (!position) return
            const next = !savedNodes[node.key]?.collapsed
            mapData.queueSaveNode(node.key, { x: Math.round(position.x), y: Math.round(position.y), collapsed: next })
            setViewVersion((value) => value + 1)
          },
          [mapData, positions, savedNodes],
        )
        const menuItemsForNode = useCallback(
          (node) => {
            if (node.kind === 'root') return []
            const items = node.kind === 'session' ? buildMenuItemsForSession(deps, sessions.byId?.[node.id] ?? { id: node.id }) : buildMenuItemsForKnowledge(deps, node)
            const layoutKids = (graph.layoutChildrenOf ?? graph.childrenOf).get(node.key) ?? []
            if (layoutKids.length > 0) {
              const collapseItem = {
                id: 'collapse',
                label: savedNodes[node.key]?.collapsed ? t('expand') : t('collapse'),
                onSelect: () => toggleCollapseNode(node),
              }
              const separatorIndex = items.findIndex((item) => item.separator)
              if (separatorIndex >= 0) items.splice(separatorIndex, 0, collapseItem)
              else items.push(collapseItem)
            }
            if (graph.manualParent?.has(node.key)) {
              items.push({ separator: true })
              items.push({
                id: 'detach',
                label: t('detach'),
                onSelect: () => {
                  mapData.setManualParent(node.key, null)
                  ui.toast(t('detachToast'))
                  setViewVersion((value) => value + 1)
                },
              })
            }
            return items
          },
          [deps, sessions, graph, savedNodes, t, toggleCollapseNode, mapData, ui],
        )

        // Toolbar workspace switcher: instant, no confirmation. The map view switches;
        // the app's active workspace (and therefore the left tree) is not changed here.
        const switchWorkspace = useCallback(
          (path) => {
            const target = typeof path === 'string' && path !== '' ? path : null
            const item = target ? workspaceItems.find((candidate) => normPath(candidate.path) === normPath(target)) : undefined
            const changed = mapData.setDisplayRoot(target)
            if (changed && item) ui.toast(t('workspaceSwitchToast', { title: item.title || item.path }))
          },
          [mapData, workspaceItems, ui, t],
        )
        const activeWorkspacePath = workspace.activeItem?.path

        const toolbar = h(
          'div',
          { className: 'dsm-map-toolbar' },
          h(
            'div',
            { className: 'dsm-toolbar-group' },
            h(
              'div',
              { className: 'dsm-map-head' },
              h('span', { className: 'dsm-map-title' }, t('mapTitle')),
              h(
                'div',
                { className: 'dsm-workspace-row' },
                h(
                  'div',
                  { className: 'dsm-workspace-picker', ref: workspacePickerRef },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsm-map-select dsm-workspace-select',
                      'data-dsm-action': 'workspace-switch',
                      'aria-haspopup': 'listbox',
                      'aria-expanded': workspaceMenuOpen ? 'true' : 'false',
                      'aria-label': t('workspaceSwitcher'),
                      title: workspaceRoot ? `${t('workspaceSwitcher')}: ${workspaceRoot}` : t('workspaceSwitcher'),
                      disabled: workspaceItems.length === 0,
                      onClick: () => setWorkspaceMenuOpen((value) => !value),
                      onKeyDown: (event) => {
                        if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          setWorkspaceMenuOpen(true)
                        }
                      },
                    },
                    h(
                      'span',
                      { className: 'dsm-workspace-value' },
                      workspace.item?.title || workspace.item?.path || t('workspaceSwitcher'),
                    ),
                    h('span', { className: 'dsm-workspace-caret', 'aria-hidden': 'true' }, '▾'),
                  ),
                  workspaceMenuOpen
                    ? h(
                        'div',
                        { className: 'dsm-workspace-menu', role: 'listbox', 'aria-label': t('workspaceSwitcher') },
                        ...workspaceItems.map((item) => {
                          // Two independent markers:
                          //  - isCurrent  → workspace that owns the current session → 「当前会话」tag
                          //  - isDisplayed → workspace currently shown in the map → translucent blue wash
                          //                  (the wash REPLACES the old ✓ check mark)
                          const isCurrent = Boolean(activeWorkspacePath) && normPath(activeWorkspacePath) === normPath(item.path)
                          const isDisplayed = Boolean(workspaceRoot) && normPath(workspaceRoot) === normPath(item.path)
                          const itemUnread = workspaceUnread[item.path] ?? 0
                          return h(
                            'button',
                            {
                              key: item.workspaceId || item.path,
                              type: 'button',
                              role: 'option',
                              'aria-selected': isDisplayed ? 'true' : 'false',
                              'data-dsm-workspace-option': item.path,
                              'data-dsm-current': isCurrent ? 'true' : 'false',
                              'data-dsm-displayed': isDisplayed ? 'true' : 'false',
                              className: `dsm-workspace-option${isDisplayed ? ' is-displayed' : ''}${isCurrent ? ' is-current' : ''}`,
                              title: item.path,
                              onClick: (event) => {
                                event.stopPropagation()
                                setWorkspaceMenuOpen(false)
                                switchWorkspace(item.path)
                              },
                            },
                            h('span', { className: 'dsm-workspace-option-title' }, item.title || item.path),
                            isCurrent ? h('span', { className: 'dsm-workspace-current-tag' }, t('workspaceCurrent')) : null,
                            itemUnread > 0
                              ? h(
                                  'span',
                                  {
                                    className: 'dsm-tree-unread dsm-unread-summary dsm-workspace-unread',
                                    'data-dsm-workspace-unread': String(itemUnread),
                                  },
                                  t('unreadSummary', { n: itemUnread }),
                                )
                              : null,
                          )
                        }),
                      )
                    : null,
                ),
                workspace.pinned
                  ? h(
                      'button',
                      {
                        className: 'dsm-btn dsm-workspace-follow',
                        type: 'button',
                        'data-dsm-action': 'workspace-follow',
                        title: t('workspaceFollow'),
                        onClick: () => switchWorkspace(null),
                      },
                      `↩ ${t('workspaceFollow')}`,
                    )
                  : null,
              ),
            ),
            h('input', {
              className: 'dsm-map-search',
              placeholder: t('search'),
              value: query,
              'data-dsm-action': 'search',
              'aria-label': t('search'),
              onChange: (event) => setQuery(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Escape') setQuery('')
              },
            }),
            h(
              'select',
              {
                className: 'dsm-map-select',
                value: filter,
                'data-dsm-action': 'filter',
                'aria-label': t('filterAll'),
                onChange: (event) => {
                  setFilter(event.target.value)
                  prefsStore.set({ lastFilter: event.target.value })
                },
              },
              h('option', { value: 'all' }, t('filterAll')),
              h('option', { value: 'session' }, t('filterSession')),
              h('option', { value: 'running' }, t('filterRunning')),
              h('option', { value: 'unread' }, t('filterUnread')),
              h('option', { value: 'archived' }, t('filterArchived')),
              h('option', { value: 'knowledge' }, t('filterKnowledge')),
            ),
            // «未读» filter toggle (docs §5): a dedicated control so the acceptance script
            // can drive it without touching the native <select>.
            h(
              'button',
              {
                className: 'dsm-btn',
                type: 'button',
                'data-dsm-action': 'filter-unread',
                'aria-pressed': filter === 'unread' ? 'true' : 'false',
                title: t('filterUnread'),
                onClick: () => {
                  const next = filter === 'unread' ? 'all' : 'unread'
                  setFilter(next)
                  prefsStore.set({ lastFilter: next })
                },
              },
              t('filterUnread'),
            ),
            h(
              'button',
              {
                className: 'dsm-btn',
                type: 'button',
                'data-dsm-action': 'mark-all-read',
                disabled: unreadCount === 0,
                title: t('markAllRead'),
                onClick: () => actions.markAllRead(),
              },
              t('markAllRead'),
            ),
          ),
          h(
            'div',
            { className: 'dsm-toolbar-group is-end' },
            h('button', { className: 'dsm-btn dsm-icon-btn', type: 'button', title: t('zoomOut'), 'aria-label': t('zoomOut'), 'data-dsm-action': 'zoom-out', onClick: () => zoomAt(size.w / 2, size.h / 2, 0.8) }, '−'),
            h('button', { className: 'dsm-btn dsm-icon-btn', type: 'button', title: t('zoomIn'), 'aria-label': t('zoomIn'), 'data-dsm-action': 'zoom-in', onClick: () => zoomAt(size.w / 2, size.h / 2, 1.25) }, '＋'),
            h('button', { className: 'dsm-btn', type: 'button', 'data-dsm-action': 'fit', onClick: () => fitAll() }, t('fit')),
            h('button', { className: 'dsm-btn', type: 'button', 'data-dsm-action': 'auto-layout', onClick: () => actions.autoLayout() }, t('autoLayout')),
            h('button', { className: 'dsm-btn', type: 'button', 'data-dsm-action': 'refresh', onClick: () => actions.refresh({ force: true }) }, t('refresh')),
            h('button', { className: 'dsm-btn dsm-icon-btn', type: 'button', 'data-dsm-action': 'settings', title: t('settings'), 'aria-label': t('settings'), onClick: () => actions.openSettings() }, '⚙'),
            h('button', { className: 'dsm-btn is-primary', type: 'button', 'data-dsm-action': 'back', title: shortcutTitleOf(deps, t), onClick: () => actions.backToChat() }, t('back')),
          ),
        )

        const errorBar = host.error
          ? h(
              'div',
              { className: 'dsm-error-bar', 'data-dsm-error': 'host' },
              h('span', { title: host.error }, host.error),
              h('button', { className: 'dsm-btn', type: 'button', onClick: () => actions.refresh({ force: true }) }, t('retry')),
            )
          : null

        const cards = visibleCards.map((node) => {
          const position = positions[node.key]
          if (!position) return null
          const isCurrent = node.kind === 'session' && node.id === workspace.currentId
          const isPending = node.pending === true
          const knowledgeState = node.kind === 'knowledge' ? knowledgeCardState(node, knowledgeUnreadIds) : undefined
          const kindClass = node.kind === 'knowledge' ? ` is-knowledge${isPending ? ' is-pending' : ''}` : node.kind === 'root' ? ' is-root' : ''
          const isDropTarget = dropTargetKey === node.key
          const unreadEntry = node.kind === 'session' && unreadIds.has(node.id) ? unreadById[node.id] : undefined
          // Status indicator: the same native `StateDot` language as the tree.
          // Unread info is merged into "done/待读", so no separate red dot is rendered;
          // `data-dsm-unread` stays on the card as the unread semantic for acceptance.
          const statusEntry =
            node.kind === 'session' && sessionStatusSnapshot && typeof sessionStatusSnapshot.get === 'function'
              ? sessionStatusSnapshot.get(node.id)
              : undefined
          // Text badge next to 「当前」: 待回答 / 运行中 / 待阅读 (at most one, see
          // mapCardStateBadge). Knowledge cards and the root card never carry one.
          const stateBadge = node.kind === 'session' ? mapCardStateBadge(statusEntry, Boolean(unreadEntry)) : null
          const knowledgeAttrs =
            node.kind === 'knowledge'
              ? {
                  'data-dsm-knowledge-id': node.id,
                  'data-dsm-state': knowledgeState,
                  ...(node.sourceSessionId ? { 'data-dsm-source-session-id': node.sourceSessionId } : {}),
                  ...(isPending ? { 'data-dsm-pending': '1' } : {}),
                }
              : {}
          const attrs = {
            key: `${node.key}#${dragCommit}`,
            className: `dsm-card${kindClass}${isDropTarget ? ' is-drop-target' : ''}`,
            style: { left: position.x, top: position.y },
            'data-dsm-card': '',
            'data-dsm-node-key': node.key,
            'data-dsm-kind': node.kind,
            'data-current': isCurrent ? 'true' : 'false',
            'data-running': node.running ? 'true' : 'false',
            'data-archived': node.archived ? 'true' : 'false',
            'data-match': query.trim() && filtered.matches.has(node.key) ? 'true' : 'false',
            'data-selected': selectedKey === node.key ? 'true' : 'false',
            'data-collapsed': isCollapsed(node.key) ? 'true' : 'false',
            'data-drop-target': isDropTarget ? 'true' : 'false',
            ...(stateBadge ? { 'data-dsm-state-badge': stateBadge } : {}),
            ...knowledgeAttrs,
            ...(unreadEntry
              ? {
                  'data-dsm-unread': '1',
                  'data-dsm-unread-at': String(unreadEntryAt(unreadEntry)),
                  // manual 「标为未读」 is distinguishable from automatic unread (§8A.3)
                  ...(unreadEntry.manual === true ? { 'data-dsm-unread-manual': '1' } : {}),
                }
              : {}),
            ...(isPending ? {} : { onPointerDown: (event) => startCardDrag(event, node) }),
            onClick: () => {
              interactedRef.current = true
              setSelectedKey(node.key)
            },
            onDoubleClick: (event) => {
              event.stopPropagation()
              openNode(node)
            },
            onContextMenu: (event) => {
              event.preventDefault()
              event.stopPropagation()
              interactedRef.current = true
              setSelectedKey(node.key)
              ui.openMenu({ x: event.clientX, y: event.clientY, items: menuItemsForNode(node) })
            },
          }
          if (node.kind === 'root') {
            // The workspace root is a visible anchor card: never draggable, not a session,
            // and its children are connected with gray dashed parent-child lines.
            const rootChildren = (graph.layoutChildrenOf ?? graph.childrenOf).get(ROOT_KEY) ?? []
            delete attrs.onPointerDown
            delete attrs.onClick
            delete attrs.onDoubleClick
            delete attrs.onContextMenu
            return h(
              'div',
              attrs,
              h(
                'div',
                { className: 'dsm-card-head' },
                h('span', { className: 'dsm-card-kind' }, t('rootTag')),
                rootChildren.length > 0 ? h('span', { className: 'dsm-card-meta' }, t('cardChildCount', { n: rootChildren.length })) : null,
              ),
              h('div', { className: 'dsm-card-title', title: node.title }, node.title),
              h('div', { className: 'dsm-card-meta', title: node.root ?? '' }, node.root ? String(node.root).split(/[\\/]/u).filter(Boolean).pop() : ''),
            )
          }
          if (node.kind === 'knowledge') {
            const childCount = ((graph.layoutChildrenOf ?? graph.childrenOf).get(node.key) ?? []).length
            // Canvas-added knowledge (no frontmatter `source`) is identified by the file the
            // user picked, so the FILE NAME is the primary line and the auto-derived
            // knowledge title moves to the small line (field feedback).
            // Generated / session-adopted knowledge keeps its human title in front.
            const cardLabels = isPending ? null : knowledgeCardLabels(node)
            return h(
              'div',
              attrs,
              h(
                'div',
                { className: 'dsm-card-head' },
                // UX v2: native status language — spinner while generating, green
                // "done" dot while unread, empty slot once read (spec §3).
                renderKnowledgeStateIndicator(t, knowledgeState),
                h('span', { className: 'dsm-card-kind' }, t('knowledgeTag')),
                isPending
                  ? h('span', { className: 'dsm-card-meta', 'data-dsm-pending-label': 'generating' }, t('generating'))
                  : node.updatedAt
                    ? h('span', { className: 'dsm-card-meta' }, formatDate(node.updatedAt))
                    : null,
              ),
              h(
                'div',
                {
                  className: 'dsm-card-title',
                  title: cardLabels?.fileNameFirst ? String(node.path ?? '') : node.title,
                  ...(cardLabels?.fileNameFirst ? { 'data-dsm-file-name': cardLabels.fileName } : {}),
                },
                cardLabels ? cardLabels.primary : node.title,
              ),
              h(
                'div',
                { className: 'dsm-card-meta' },
                isPending
                  ? h('span', { title: node.sourceTitle ?? '' }, node.sourceTitle ? t('generateFor', { title: node.sourceTitle }) : '')
                  : h('span', { title: cardLabels?.fileNameFirst ? node.title : String(node.path ?? '') }, cardLabels?.secondary ?? ''),
                childCount > 0 ? h('span', null, t('cardChildCount', { n: childCount })) : null,
              ),
              isPending
                ? null
                : h(
                    'div',
                    { className: 'dsm-card-actions' },
                    childCount > 0
                      ? h('button', {
                          className: 'dsm-card-action',
                          type: 'button',
                          title: isCollapsed(node.key) ? t('expand') : t('collapse'),
                          onClick: (event) => {
                            event.stopPropagation()
                            toggleCollapseNode(node)
                          },
                        }, isCollapsed(node.key) ? '⊞' : '⊟')
                      : null,
                    h('button', {
                      className: 'dsm-card-action',
                      type: 'button',
                      title: t('summarize'),
                      onClick: (event) => {
                        event.stopPropagation()
                        actions.openGenerateForKnowledge(node)
                      },
                    }, '✦'),
                    h('button', {
                      className: 'dsm-card-action',
                      type: 'button',
                      title: t('open'),
                      onClick: (event) => {
                        event.stopPropagation()
                        openNode(node)
                      },
                    }, '↗'),
                  ),
            )
          }
          const childCount = ((graph.layoutChildrenOf ?? graph.childrenOf).get(node.key) ?? []).length
          return h(
            'div',
            attrs,
            h(
              'div',
              { className: 'dsm-card-head' },
              node.kind === 'session' ? renderStatusIndicator(t, statusEntry, { unread: Boolean(unreadEntry) }) : null,
              h('span', { className: 'dsm-card-kind' }, node.archived ? t('archivedTag') : t('sessionTag')),
              isCurrent ? h('span', { className: 'dsm-card-current-tag' }, t('current')) : null,
              stateBadge
                ? h(
                    'span',
                    {
                      className: `dsm-card-badge is-${stateBadge}`,
                      'data-dsm-badge': stateBadge,
                      title: t(MAP_BADGE_META[stateBadge].title),
                    },
                    t(MAP_BADGE_META[stateBadge].label),
                  )
                : null,
            ),
            h('div', { className: 'dsm-card-title', title: node.title }, node.title),
            h(
              'div',
              { className: 'dsm-card-meta' },
              h('span', null, node.updatedAt ? formatRelative(node.updatedAt) : ''),
              childCount > 0 ? h('span', null, t('cardChildCount', { n: childCount })) : null,
            ),
            h(
              'div',
              { className: 'dsm-card-actions' },
              childCount > 0
                ? h('button', {
                    className: 'dsm-card-action',
                    type: 'button',
                    title: isCollapsed(node.key) ? t('expand') : t('collapse'),
                    onClick: (event) => {
                      event.stopPropagation()
                      toggleCollapseNode(node)
                    },
                  }, isCollapsed(node.key) ? '⊞' : '⊟')
                : null,
              h('button', {
                className: 'dsm-card-action',
                type: 'button',
                title: t('fork'),
                onClick: (event) => {
                  event.stopPropagation()
                  actions.forkWithValidation(node.id)
                },
              }, '＋'),
              h('button', {
                className: 'dsm-card-action',
                type: 'button',
                title: t('summarize'),
                onClick: (event) => {
                  event.stopPropagation()
                  actions.openGenerateForSession(node.id)
                },
              }, '✦'),
              h('button', {
                className: 'dsm-card-action',
                type: 'button',
                title: t('settings'),
                onClick: (event) => {
                  event.stopPropagation()
                  setSelectedKey(node.key)
                  ui.openMenu({ x: event.clientX, y: event.clientY, items: menuItemsForNode(node) })
                },
              }, '⋯'),
            ),
          )
        })

        const contentNodeCount = Math.max(0, nodeCount - (graph.byKey.has(ROOT_KEY) ? 1 : 0))
        const empty = contentNodeCount === 0 && !host.loading
        const status = h(
          'div',
          { className: 'dsm-map-status' },
          h('span', null, t('nodesEdges', { n: contentNodeCount, e: graph.edges.length })),
          h('span', null, t('knowledgeCount', { n: graph.nodes.filter((node) => node.kind === 'knowledge').length })),
          unreadCount > 0
            ? h(
                'span',
                { className: 'dsm-unread-summary', 'data-dsm-unread-summary': String(unreadCount) },
                t('unreadSummary', { n: unreadCount }),
              )
            : null,
          host.indexStatus?.running
            ? h('span', { className: 'dsm-index-badge' }, h('span', { className: 'dsm-index-dot is-running' }), t('indexing', { done: host.indexStatus.scanned, total: host.indexStatus.total }))
            : h('span', { className: 'dsm-index-badge' }, h('span', { className: 'dsm-index-dot' }), t('indexed')),
          selectedNode ? h('span', null, t('statusSelected', { title: selectedNode.title })) : null,
          h('span', { className: 'dsm-spacer' }),
          h('span', { className: 'dsm-legend' }, h('span', { className: 'dsm-legend-line is-parent' }), t('legendParent')),
          h('span', { className: 'dsm-legend' }, h('span', { className: 'dsm-legend-line is-fork' }), t('legendFork')),
          h('span', { className: 'dsm-legend' }, h('span', { className: 'dsm-legend-line is-knowledge' }), t('legendKnowledge')),
          h('span', { className: 'dsm-legend' }, h('span', { className: 'dsm-legend-line is-reference' }), t('legendReference')),
        )

        return h(
          'div',
          { className: 'dsm-map', 'data-dsm-panel': 'map' },
          toolbar,
          errorBar,
          h(
            'div',
            {
              className: `dsm-map-canvas${panning ? ' is-panning' : ''}`,
              ref: containerRef,
              'data-dsm-map-canvas': '',
            },
            h('canvas', { className: 'dsm-map-edges', ref: canvasRef, 'aria-hidden': 'true' }),
            h('div', {
              className: 'dsm-overview-spinners',
              ref: spinnerLayerRef,
              'data-dsm-overview-spinners': '',
              'aria-hidden': 'true',
            }),
            h('div', { className: 'dsm-world', ref: worldRef }, ...cards.filter(Boolean)),
            host.loading ? h('div', { className: 'dsm-map-loading' }, h('span', { className: 'dsm-spin' }), t('loading')) : null,
            empty
              ? h(
                  'div',
                  { className: 'dsm-map-empty' },
                  h('div', { className: 'dsm-map-empty-title' }, t('emptyMap')),
                  h('div', { className: 'dsm-map-empty-hint' }, t('emptyMapHint')),
                )
              : null,
            contentNodeCount > 0 && filtered.nodes.length <= 1
              ? h('div', { className: 'dsm-map-empty' }, h('div', { className: 'dsm-map-empty-title' }, t('noMatch')))
              : null,
            showMinimap
              ? h('canvas', {
                  className: 'dsm-minimap',
                  ref: minimapRef,
                  'data-dsm-minimap': '',
                  onClick: (event) => {
                    const canvas = event.currentTarget
                    const rect = canvas.getBoundingClientRect()
                    const bounds = layout.bounds
                    if (!bounds || bounds.empty) return
                    const scale = Math.min((rect.width - 12) / Math.max(1, bounds.width), (rect.height - 12) / Math.max(1, bounds.height))
                    const offsetX = (rect.width - bounds.width * scale) / 2 - bounds.x * scale
                    const offsetY = (rect.height - bounds.height * scale) / 2 - bounds.y * scale
                    const wx = (event.clientX - rect.left - offsetX) / scale
                    const wy = (event.clientY - rect.top - offsetY) / scale
                    const zoom = viewRef.current.zoom
                    applyView({ x: size.w / 2 - wx * zoom, y: size.h / 2 - wy * zoom, zoom })
                  },
                })
              : null,
          ),
          status,
        )
      }
    }

    // ---------------------------------------------------------------- canvas helpers
    function readCanvasColors(element) {
      let style
      try {
        style = getComputedStyle(element)
      } catch {
        style = null
      }
      const read = (name, fallback) => {
        const value = style?.getPropertyValue?.(name)?.trim()
        return value && value !== '' ? value : fallback
      }
      return {
        fork: read('--dsw-alias-label-tertiary', '#98a2b3'),
        knowledge: read('--dsw-alias-state-success-primary', '#2f9e63'),
        reference: read('--dsw-alias-state-warn-primary', '#b07a1f'),
        root: read('--dsw-alias-border-l3', '#c3cad6'),
        session: read('--dsw-alias-label-secondary', '#6b7280'),
        // overview session-dot status colours, same tokens as the tree dots
        success: read('--dsw-alias-state-success-primary', '#22c55e'),
        warn: read('--dsw-alias-state-warn-primary', '#f59e0b'),
        idle: read('--dsw-alias-label-tertiary', '#81858c'),
        muted: read('--dsw-alias-label-tertiary', '#9aa4b2'),
        text: read('--dsw-alias-label-secondary', '#6b7280'),
        brand: read('--dsw-alias-brand-primary', '#247bbf'),
      }
    }

    function drawArrow(g, start, end, color, options = {}) {
      g.strokeStyle = color
      g.lineWidth = options.width ?? 1.6
      g.setLineDash(options.dashed ? [5, 4] : [])
      const dx = end.x - start.x
      const bend = options.bend ?? 0
      const curve = Math.max(24, Math.abs(dx) * 0.42)
      g.beginPath()
      g.moveTo(start.x, start.y)
      g.bezierCurveTo(start.x + curve, start.y + bend, end.x - curve, end.y + bend, end.x, end.y)
      g.stroke()
      g.setLineDash([])
      if (options.noArrow) return
      const direction = Math.atan2(end.y - start.y, end.x - start.x)
      const size = 7
      g.fillStyle = color
      g.beginPath()
      g.moveTo(end.x, end.y)
      g.lineTo(end.x - size * Math.cos(direction - 0.42), end.y - size * Math.sin(direction - 0.42))
      g.lineTo(end.x - size * Math.cos(direction + 0.42), end.y - size * Math.sin(direction + 0.42))
      g.closePath()
      g.fill()
    }

    function hitTestNode(px, py, positions, keys, view, cardW, cardH) {
      let best
      let bestDistance = 18
      for (const key of keys) {
        const position = positions[key]
        if (!position) continue
        const cx = (position.x + cardW / 2) * view.zoom + view.x
        const cy = (position.y + cardH / 2) * view.zoom + view.y
        const distance = Math.hypot(cx - px, cy - py)
        if (distance < bestDistance) {
          bestDistance = distance
          best = key
        }
      }
      return best
    }

    // ---------------------------------------------------------------- 11. sidebar tree
    /** Stable "most recently updated first" ordering, reused as the activity tie-break. */
    function byUpdatedAtDesc(a, b) {
      return (Number(b?.updatedAt) || 0) - (Number(a?.updatedAt) || 0) || String(a?.id ?? '').localeCompare(String(b?.id ?? ''))
    }

    /** Coerce a timestamp-ish value to a finite number; null / missing / unparseable → undefined. */
    function finiteTime(value) {
      if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
      if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value)
        return Number.isFinite(parsed) ? parsed : undefined
      }
      return undefined
    }

    /**
     * Sidebar-tree ordering key: the latest HUMAN-authored prompt time
     * (`projectionValues.sessionListMetadata.lastPromptAt`, officially "Latest
     * human-authored prompt time in the folded prefix"), falling back to the
     * session's `updatedAt`, then 0.
     *
     * `updatedAt = max(summary.updatedAt, lastPromptAt)` is pushed forward by
     * assistant / tool activity, so using it alone can reorder the tree after an
     * assistant turn the user never asked for. The tree therefore sorts by this
     * key: the session the human most recently typed into stays on top of its layer.
     */
    function sessionActivityTime(row) {
      const promptAt = finiteTime(row?.projectionValues?.sessionListMetadata?.lastPromptAt)
      if (promptAt !== undefined) return promptAt
      const updatedAt = finiteTime(row?.updatedAt)
      return updatedAt !== undefined ? updatedAt : 0
    }

    /** Sidebar-tree layer order: activity desc, then updatedAt desc, then id (stable). */
    function byActivityDesc(a, b) {
      return sessionActivityTime(b) - sessionActivityTime(a) || byUpdatedAtDesc(a, b)
    }

    /**
     * Pure three-layer sidebar-tree model: parent → current layer → children.
     *
     * The "current layer" holds the current session plus its siblings:
     *   - current has a parent → every other child of the SAME parent;
     *   - current is top-level → every other top-level session of the SAME workspace
     *     (`workspaceSessionIds` first, then cwd under `workspaceRoot`), so sessions
     *     from other workspaces can never leak into the layer.
     * Both layers are subagent-filtered (unless `showSubagents`), ordered by
     * `sessionActivityTime` desc — the latest human-authored prompt time
     * (`lastPromptAt`), falling back to `updatedAt`, tie-broken by `updatedAt`
     * desc and then id — and are capped at `limit` (default 20).
     * `expandSiblings` / `expandChildren` reveal the remainder.
     *
     * Archived rows (`archived` ids):
     *   - `showArchived !== false` (default): kept in both layers, the caller renders
     *     them dimmed — this is the pre-existing behaviour;
     *   - `showArchived === false`: filtered out of BOTH the sibling layer and the
     *     children layer, and the parent row is dropped when the parent itself is
     *     archived (the caller falls back to the workspace-root anchor). Siblings are
     *     still computed from the REAL `parentId`; hiding the parent row must not turn
     *     the current session into a top-level one (that would leak unrelated
     *     workspace roots into the layer).
     *   - The current session itself is ALWAYS returned, even when it is archived: it
     *     is the tree anchor, so callers keep its dimmed style and archived badge.
     *
     * Pure: same input → same output (exposed on `window.__dsm_model` for unit tests).
     *
     * @param {object} input
     * @param {object} [input.byId]                sessions snapshot byId
     * @param {string} [input.currentId]
     * @param {boolean} [input.showSubagents]
     * @param {boolean} [input.showArchived]       false → hide archived siblings/children/parent row
     * @param {string} [input.workspaceRoot]       workspace path (top-level layer filter)
     * @param {Iterable} [input.workspaceSessionIds]
     * @param {Iterable} [input.archived]          archived session ids (used when showArchived === false)
     * @param {number} [input.limit]
     * @param {boolean} [input.expandSiblings]
     * @param {boolean} [input.expandChildren]
     * @returns {{current: object|undefined, parent: object|undefined, siblings: Array,
     *   siblingsTotal: number, hiddenSiblings: number, children: Array, childrenTotal: number,
     *   hiddenChildren: number, limit: number, expandSiblings: boolean, expandChildren: boolean}}
     */
    function computeSidebarTreeLayers(input) {
      const opts = input ?? {}
      const byId = opts.byId && typeof opts.byId === 'object' ? opts.byId : {}
      const currentId = typeof opts.currentId === 'string' ? opts.currentId : undefined
      const current = currentId ? byId[currentId] : undefined
      const showSubagents = opts.showSubagents === true
      const showArchived = opts.showArchived !== false
      const archivedInput = opts.archived
      const archivedSet = archivedInput instanceof Set ? archivedInput : new Set(Array.isArray(archivedInput) ? archivedInput : [])
      const workspaceRoot = typeof opts.workspaceRoot === 'string' ? opts.workspaceRoot : undefined
      const idsInput = opts.workspaceSessionIds
      const workspaceSessionIds = idsInput instanceof Set ? idsInput : new Set(Array.isArray(idsInput) ? idsInput : [])
      const limitRaw = Number(opts.limit)
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : SIDEBAR_LAYER_LIMIT
      const expandSiblings = opts.expandSiblings === true
      const expandChildren = opts.expandChildren === true
      const rows = Object.values(byId).filter((row) => row && typeof row === 'object' && typeof row.id === 'string')
      // Recorded fork lineage (plugin-performed forks; DSH >= 0.2.2 ordinary forks
      // carry no native parentId (docs/architecture.md#compatibility). It only fills
      // the gap: a native parentId always wins.
      const forkParentsInput = opts.forkParents
      const forkParents = forkParentsInput && typeof forkParentsInput === 'object' ? forkParentsInput : {}
      const recordedParentOf = (row) => {
        if (!row || typeof row.id !== 'string') return undefined
        const parentId = forkParents[row.id]
        return typeof parentId === 'string' && parentId !== '' ? parentId : undefined
      }
      const parentIdForSiblings = current
        ? typeof current.parentId === 'string'
          ? current.parentId
          : recordedParentOf(current)
        : undefined
      const parent = parentIdForSiblings !== undefined ? byId[parentIdForSiblings] : undefined
      // Two different "parent" roles: `parentIdForSiblings` builds the current layer from
      // the real parentId (even when that parent row is hidden), while `parentForDisplay`
      // is what the UI may actually render. Hiding an archived parent — or a parent row
      // missing from the snapshot — must not fall through to the top-level branch.
      const parentForDisplay = parent && (showArchived || !archivedSet.has(parentIdForSiblings)) ? parent : undefined
      const inLayer = (row) =>
        row.id !== currentId && (showSubagents || row.origin !== 'subagent') && (showArchived || !archivedSet.has(row.id))
      const inWorkspace = (row) => {
        if (!workspaceRoot) return workspaceSessionIds.size === 0 || workspaceSessionIds.has(row.id)
        return sessionInWorkspace(row, workspaceRoot, workspaceSessionIds)
      }
      let allSiblings = []
      if (current) {
        if (parentIdForSiblings !== undefined) {
          allSiblings = rows.filter(
            (row) => inLayer(row) && (row.parentId === parentIdForSiblings || recordedParentOf(row) === parentIdForSiblings),
          )
        } else {
          // Top-level layer: never list another workspace's root sessions.
          allSiblings = rows.filter(
            (row) => inLayer(row) && !row.parentId && recordedParentOf(row) === undefined && inWorkspace(row),
          )
        }
        allSiblings.sort(byActivityDesc)
      }
      const allChildren = current
        ? rows
            .filter((row) => inLayer(row) && (row.parentId === current.id || recordedParentOf(row) === current.id))
            .sort(byActivityDesc)
        : []
      const take = (list, expand) => (expand ? list.slice() : list.slice(0, limit))
      const siblings = take(allSiblings, expandSiblings)
      const children = take(allChildren, expandChildren)
      return {
        // The current row is the tree anchor and stays visible even when archived; the
        // caller keeps its dimmed style / archived badge.
        current: current ?? undefined,
        parent: parentForDisplay ?? undefined,
        siblings,
        siblingsTotal: allSiblings.length,
        hiddenSiblings: allSiblings.length - siblings.length,
        children,
        childrenTotal: allChildren.length,
        hiddenChildren: allChildren.length - children.length,
        limit,
        expandSiblings,
        expandChildren,
      }
    }

    function makeSidebarTree(deps) {
      return function SidebarTree() {
        const { ctx, t, prefsStore, actions } = deps
        const sessions = useServiceList(ctx, 'sessions', EMPTY_SESSIONS)
        const workspaces = useServiceList(ctx, 'workspaces', EMPTY_WORKSPACES)
        const sessionStatusSnapshot = useSessionStatus(ctx)
        const prefs = useStore(prefsStore)
        const unreadSnapshot = useStore(deps.unreadStore.store)
        const unreadIds = useMemo(() => new Set(unreadSnapshot.ids ?? []), [unreadSnapshot])
        const unreadById = unreadSnapshot.byId ?? {}
        const unreadCount = unreadSnapshot.count ?? 0
        const workspace = useMemo(() => resolveCurrentWorkspace(sessions, workspaces, ctx), [sessions, workspaces, ctx])
        const byId = sessions.byId ?? {}
        const archivedIds = workspaces.archivedSessionIds ?? []
        const archived = new Set(archivedIds)
        const currentId = workspace.currentId
        const showSubagents = prefs.showSubagents === true
        const showArchived = prefs.showArchived !== false
        // Recorded fork lineage (plugin-performed forks) fills the missing native
        // parentId on DSH >= 0.2.2 (docs/architecture.md#compatibility).
        const mapSnapshot = useStore(deps.mapData.store)
        const forkParents = mapSnapshot.layout?.forkParents ?? EMPTY_OBJECT
        // Two independent expansion states: current-layer siblings and children.
        const [expandSiblings, setExpandSiblings] = useState(false)
        const [expandChildren, setExpandChildren] = useState(false)
        const layers = useMemo(
          () =>
            computeSidebarTreeLayers({
              byId,
              currentId,
              showSubagents,
              showArchived,
              workspaceRoot: workspace.item?.path,
              workspaceSessionIds: workspace.item?.sessionIds,
              archived: archivedIds,
              forkParents,
              expandSiblings,
              expandChildren,
            }),
          [byId, currentId, showSubagents, showArchived, workspace.item?.path, workspace.item?.sessionIds, archivedIds, forkParents, expandSiblings, expandChildren],
        )
        const current = layers.current
        const parent = layers.parent
        const currentRowRef = useRef(null)
        // Current layer = siblings + current ordered together by activity (last human
        // prompt) desc, so the highlighted current row sits in its natural position
        // among its peers.
        const layerRows = useMemo(() => {
          const rows = [...layers.siblings]
          if (current) rows.push(current)
          return rows.sort(byActivityDesc)
        }, [layers, current])

        useEffect(() => {
          if (currentRowRef.current?.scrollIntoView) {
            try {
              currentRowRef.current.scrollIntoView({ block: 'nearest' })
            } catch {
              /* jsdom-ish environments */
            }
          }
        }, [currentId])

        const openContextMenu = (event, row, role) => {
          event.preventDefault()
          event.stopPropagation()
          const items = buildMenuItemsForSession(deps, row)
          if ((role === 'current' || role === 'sibling') && parent) {
            items.unshift({ id: 'open-parent', label: `${t('open')}: ${titleOf(parent)}`, onSelect: () => actions.openSession(parent.id) }, { separator: true })
          }
          deps.ui.openMenu({ x: event.clientX, y: event.clientY, items })
        }

        const rowElement = (row, role, depth) => {
          const isArchived = archived.has(row.id)
          const isCurrent = role === 'current'
          const unreadEntry = unreadIds.has(row.id) ? unreadById[row.id] : undefined
          // Status indicator: native `StateDot` language. Sidecar unread is
          // merged into "done/待读", so the old red unread dot is no longer rendered;
          // `data-dsm-unread` stays on the row as the unread semantic for acceptance.
          const statusEntry = sessionStatusSnapshot && typeof sessionStatusSnapshot.get === 'function' ? sessionStatusSnapshot.get(row.id) : undefined
          const childCount = Object.values(byId).filter(
            (candidate) =>
              (candidate?.parentId === row.id || forkParents[candidate?.id] === row.id) &&
              (showSubagents || candidate.origin !== 'subagent'),
          ).length
          return h(
            'div',
            {
              key: `${role}:${row.id}`,
              ref: isCurrent ? currentRowRef : undefined,
              className: `dsm-row${isCurrent ? ' is-current' : ''}${isArchived ? ' is-muted' : ''}${unreadEntry ? ' is-unread' : ''}`,
              'data-dsm-tree-row': '',
              'data-dsm-tree-role': role,
              'data-dsm-tree-depth': String(depth),
              'data-dsm-session-id': row.id,
              'data-dsm-activity-at': String(sessionActivityTime(row)),
              ...(unreadEntry
                ? {
                    'data-dsm-unread': '1',
                    'data-dsm-unread-at': String(unreadEntryAt(unreadEntry)),
                    // manual 「标为未读」 is distinguishable from automatic unread (§8A.3)
                    ...(unreadEntry.manual === true ? { 'data-dsm-unread-manual': '1' } : {}),
                  }
                : {}),
              title: unreadEntry ? `${titleOf(row)} · ${t('unreadSummary', { n: unreadCount })}` : titleOf(row),
              onClick: () => (isArchived ? actions.openArchivedSession(row.id) : actions.openSession(row.id)),
              onDoubleClick: () => (isArchived ? actions.openArchivedSession(row.id) : actions.openSession(row.id)),
              onContextMenu: (event) => openContextMenu(event, row, role),
            },
            // The tree keeps the legacy grey idle dot (`idleDot: true`); the map card
            // deliberately does not (native idle-hidden behaviour).
            renderStatusIndicator(t, statusEntry, { unread: Boolean(unreadEntry), idleDot: true }),
            h('span', { className: 'dsm-row-title' }, titleOf(row) || t('untitled')),
            h(
              'span',
              { className: 'dsm-row-meta' },
              childCount > 0 ? h('span', { className: 'dsm-count-badge', title: t('children') }, t('childBadge', { n: childCount })) : null,
              isCurrent ? h('span', { className: 'dsm-tag-current' }, t('current')) : null,
              isArchived ? h('span', { className: 'dsm-badge' }, t('archivedTag')) : null,
            ),
          )
        }

        const rootAnchor = h(
          'div',
          {
            className: 'dsm-row is-root',
            'data-dsm-tree-row': '',
            'data-dsm-tree-role': 'parent',
            'data-dsm-tree-depth': '0',
            'data-dsm-root-row': '',
            // Synthetic workspace anchor (no session row): no activity time of its own.
            'data-dsm-activity-at': '0',
            title: workspace.item?.path ?? '',
          },
          h('span', { className: 'dsm-badge' }, '◇'),
          h('span', { className: 'dsm-row-title' }, workspace.item?.title ? `${t('root')} · ${workspace.item.title}` : t('root')),
        )

        const header = h(
          'div',
          { className: 'dsm-tree-head' },
          h('span', { className: 'dsm-tree-title' }, t('treeTitle')),
          unreadCount > 0
            ? h(
                'span',
                { className: 'dsm-tree-unread dsm-unread-summary', 'data-dsm-unread-summary': String(unreadCount) },
                t('unreadSummary', { n: unreadCount }),
              )
            : null,
          h(
            'div',
            { className: 'dsm-tree-actions' },
            h('button', { className: 'dsm-btn is-primary', type: 'button', 'data-dsm-action': 'open-map', title: shortcutTitleOf(deps, t), onClick: () => actions.openMap() }, t('openMapBtn')),
          ),
        )

        const hint =
          prefs.hintShown === true
            ? null
            : h(
                'div',
                { className: 'dsm-tree-hint', 'data-dsm-hint': 'first-run' },
                h('button', {
                  className: 'dsm-icon-btn dsm-tree-hint-close',
                  type: 'button',
                  'aria-label': t('hintOk'),
                  onClick: () => prefsStore.set({ hintShown: true }),
                }, '✕'),
                h('div', { className: 'dsm-tree-hint-title' }, t('hintTitle')),
                h('div', null, t('hint')),
                h(
                  'div',
                  { style: { marginTop: 4, display: 'flex', gap: 6 } },
                  h('button', { className: 'dsm-btn', type: 'button', onClick: () => prefsStore.set({ hintShown: true }) }, t('hintOk')),
                ),
              )

        // ---- depth 2: children of the current session (one more indent + own rail).
        // No separate "子会话 N" heading: the current row already shows the child-count
        // badge. The block is nested inside the current row's item and rendered right
        // after it, so the depth-2 rail starts at the current row's bottom edge.
        const childrenBlock =
          current && layers.childrenTotal > 0
            ? h(
                'div',
                { className: 'dsm-tree-block is-children', 'data-dsm-tree-level': 'children' },
                h(
                  'div',
                  { className: 'dsm-tree-group dsm-tree-rows' },
                  ...layers.children.map((child) => rowElement(child, 'child', 2)),
                ),
              )
            : null
        const childrenMore =
          current && layers.childrenTotal > 0
            ? layers.hiddenChildren > 0
              ? h('button', { className: 'dsm-ghost dsm-tree-more is-children-more', type: 'button', onClick: () => setExpandChildren(true) }, t('moreChildren', { n: layers.hiddenChildren }))
              : expandChildren && layers.childrenTotal > layers.limit
                ? h('button', { className: 'dsm-ghost dsm-tree-more is-children-more', type: 'button', onClick: () => setExpandChildren(false) }, t('lessChildren'))
                : null
            : null
        const childrenEmpty = current && layers.childrenTotal === 0 ? h('div', { className: 'dsm-tree-empty' }, t('noChildren')) : null

        // ---- depth 1: current layer = siblings + current, ordered by activity desc.
        // The children block is rendered immediately after the CURRENT row (and before
        // any sibling that sorts after it), which is the classic ├ current / └ children.
        const layerItem = (row, role) =>
          h(
            'div',
            { key: `item:${role}:${row.id}`, className: 'dsm-tree-item', 'data-dsm-tree-item': role },
            rowElement(row, role, 1),
            role === 'current' ? childrenBlock : null,
            role === 'current' ? childrenMore : null,
            role === 'current' ? childrenEmpty : null,
          )

        const siblingsMore =
          layers.hiddenSiblings > 0
            ? h('button', { className: 'dsm-ghost dsm-tree-more is-siblings-more', 'data-dsm-tree-more': 'siblings', type: 'button', onClick: () => setExpandSiblings(true) }, t('moreSiblings', { n: layers.hiddenSiblings }))
            : expandSiblings && layers.siblingsTotal > layers.limit
              ? h('button', { className: 'dsm-ghost dsm-tree-more is-siblings-more', 'data-dsm-tree-more': 'siblings', type: 'button', onClick: () => setExpandSiblings(false) }, t('lessSiblings'))
              : null

        const body = h(
          'div',
          { className: 'dsm-tree-body' },
          current
            ? h(
                'div',
                { className: 'dsm-tree-group' },
                parent ? rowElement(parent, 'parent', 0) : rootAnchor,
                h(
                  'div',
                  { className: 'dsm-tree-block', 'data-dsm-tree-level': 'current' },
                  h(
                    'div',
                    { className: 'dsm-tree-group dsm-tree-rows' },
                    ...layerRows.map((row) => layerItem(row, row.id === current.id ? 'current' : 'sibling')),
                  ),
                ),
                siblingsMore,
              )
            : h(
                'div',
                { className: 'dsm-empty' },
                h('div', null, t('empty')),
                h('div', { style: { marginTop: 4, fontSize: 11.5, color: 'var(--dsw-alias-label-tertiary,#9aa4b2)' } }, t('treeEmptyHint')),
              ),
        )

        return h(
          'div',
          { className: 'dsm-tree', 'data-dsm-tree': 'sidebar' },
          header,
          hint,
          body,
          h(
            'div',
            { className: 'dsm-tree-foot' },
            h('span', null, t('onlyRelations')),
            h('button', { className: 'dsm-icon-btn', type: 'button', title: t('settings'), 'data-dsm-action': 'settings', onClick: () => actions.openSettings() }, '⚙'),
          ),
        )
      }
    }

    // ---------------------------------------------------------------- 11b. persistent sidebar-mode toggle
    /**
     * The sidebar-mode entry point that survives a `native` switch.
     *
     * Registered on the shell's own `sidebar.footer.action` list slot (declared by
     * `ui-sidebar`; rendered as `renderSlot("sidebar.footer.action", { wide })` inside
     * the sidebar footer). That area belongs to the shell, NOT to the native session
     * list, so the plugin never touches official list DOM. Registration is independent
     * from the `sidebar.workspaces` tree entry, which is disposed while in native mode —
     * hence the toggle stays mounted in BOTH modes and native is never a dead end.
     *
     * Props: `{ wide }` (wide sidebar → icon + text, collapsed rail → icon only).
     */
    function makeSidebarModeToggle(deps) {
      return function SidebarModeToggle(props) {
        const prefs = useStore(deps.prefsStore)
        const t = deps.t
        const wide = props?.wide !== false
        const mode = prefs.sidebarMode === 'native' ? 'native' : 'tree'
        const target = mode === 'native' ? 'tree' : 'native'
        const label = mode === 'native' ? t('footerToggleToTree') : t('footerToggleToNative')
        const hint = mode === 'native' ? t('footerToggleHintTree') : t('footerToggleHintNative')
        const children = [h('span', { className: 'dsm-footer-toggle-glyph', 'aria-hidden': 'true' }, mode === 'native' ? '⚏' : '≡')]
        if (wide) children.push(h('span', { className: 'dsm-footer-toggle-label' }, label))
        return h(
          'button',
          {
            type: 'button',
            className: `dsm-footer-toggle${wide ? '' : ' is-icon-only'}`,
            'data-dsm-action': 'sidebar-mode-toggle',
            'data-dsm-mode': mode,
            'aria-pressed': mode === 'tree' ? 'true' : 'false',
            'aria-label': `${label} · ${hint}`,
            title: hint,
            onClick: () => deps.actions.setSidebarMode(target),
          },
          ...children,
        )
      }
    }

    // ---------------------------------------------------------------- 12. actions
    function createActions(ctx, deps) {
      const { t, rpc, ui, mapData, prefsStore } = deps
      const uiWorkspace = () => ctx.get('uiWorkspace')
      const sessionsService = () => ctx.get('sessions')
      const currentWorkspaceItem = () => resolveCurrentWorkspace(sessionsSnapshot(ctx), workspacesSnapshot(ctx), ctx).item
      /**
       * Workspace that owns the map's knowledge/action context. When the toolbar
       * switcher pinned another workspace the map is showing that one, so knowledge
       * reads/writes must resolve paths against it — not against the active session's
       * workspace (the two differ only while the pin is set).
       */
      const mapWorkspaceItem = () => {
        // The map's displayed workspace (toolbar pin, else the active one) is the truth
        // for canvas/map actions. The loaded snapshot's `workspaceRoot` can lag behind
        // `openWorkspace` / a pin switch until the next `map.load`, which used to send
        // session-scoped RPCs at the previous workspace (E_SOURCE / wrong knowledge dir).
        const displayed = mapData.displayedWorkspaceNow?.()
        if (typeof displayed?.item?.path === 'string' && displayed.item.path !== '') return displayed.item
        const root = mapData.getSnapshot().workspaceRoot
        if (root) {
          const items = Array.isArray(workspacesSnapshot(ctx).items) ? workspacesSnapshot(ctx).items : []
          const match = items.find((item) => typeof item?.path === 'string' && normPath(item.path) === normPath(root))
          if (match) return match
        }
        return currentWorkspaceItem()
      }
      const mapWorkspaceRoot = () => mapWorkspaceItem()?.path

      /** Fork child titles inherit the parent's visible title (`title` first, then `displayTitle`). */
      function parentTitleOf(row) {
        if (row && typeof row.title === 'string' && row.title.trim() !== '') return row.title
        return titleOf(row)
      }

      /**
       * Titles the Client already shows for one workspace, used by the Host to keep
       * default child titles distinct (docs/usage.md#fork-titles-and-lineage "修订 B").
       *
       * The Host used to derive this by replaying up to 100 session logs per fork
       * (measured 4.4–4.7 s). The snapshot we already hold is authoritative for what
       * the user can see, so it travels with the RPC instead.
       * @param {string} workspaceRoot
       * @param {string[]} [sessionIds] native membership of that workspace
       * @returns {string[]} unique non-empty titles (bounded)
       */
      function knownWorkspaceTitles(workspaceRoot, sessionIds) {
        const rows = Object.values(sessionsSnapshot(ctx).byId ?? {})
        const out = []
        const seen = new Set()
        const ownedSessionIds = new Set(Array.isArray(sessionIds) ? sessionIds : [])
        for (const row of rows) {
          if (!row || typeof row.id !== 'string') continue
          if (!sessionInWorkspace(row, workspaceRoot, ownedSessionIds)) continue
          const title =
            typeof row.displayTitle === 'string' && row.displayTitle.trim() !== ''
              ? row.displayTitle.trim()
              : typeof row.title === 'string' && row.title.trim() !== ''
                ? row.title.trim()
                : ''
          if (title === '' || seen.has(title)) continue
          seen.add(title)
          out.push(title)
          if (out.length >= 500) break
        }
        return out
      }

      /**
       * Ask the Host for the canonical default child title (template + byte budget live
       * Host-side). Any failure falls back to the identical local template so the fork
       * flow never blocks; first-message auto-titling is simply skipped in that case.
       */
      async function resolveChildDefaultTitle(request) {
        const parentTitle = String(request.parentTitle ?? '').trim()
        let hostTemplate
        if (request.workspaceRoot) {
          try {
            const value = await rpc.call(
              'fork.childCreated',
              {
                workspaceRoot: request.workspaceRoot,
                childId: request.childId,
                parentId: request.parentId,
                parentTitle,
                forkedAt: Date.now(),
                knownTitles: knownWorkspaceTitles(request.workspaceRoot, request.sessionIds),
              },
              { timeoutMs: HOST_TIMEOUT_MS },
            )
            if (typeof value?.template === 'string') hostTemplate = value.template
            const hostTitle = typeof value?.defaultTitle === 'string' ? value.defaultTitle.trim() : ''
            if (hostTitle !== '') return truncateUtf8(hostTitle, CHILD_TITLE_BYTE_LIMIT)
          } catch (error) {
            console.info(
              '[dsh-session-mapper] fork.childCreated unavailable, using local default title:',
              error?.code ?? error?.message ?? error,
            )
          }
        }
        return buildChildDefaultTitle(parentTitle, hostTemplate ? { template: hostTemplate } : {})
      }

      // ---- knowledge UX v2 helpers (native sidebar preview / editor / adopt) ------
      /** Native `sidebarRight` service (spec §5 / native-knowledge-integration §1.1). */
      function sidebarRightService() {
        // Declared in `inject`, so property access is the documented path; `ctx.get`
        // stays as a defensive fallback for older shells.
        try {
          const service = ctx.sidebarRight
          if (service) return service
        } catch {
          /* not available yet */
        }
        try {
          return ctx.get('sidebarRight')
        } catch {
          return undefined
        }
      }

      function sessionRowsNow() {
        return Object.values(sessionsSnapshot(ctx).byId ?? {})
      }

      /** Session id for a native knowledge address (spec §5 fallback chain). */
      function knowledgeSessionIdFor(doc) {
        const workspace = mapWorkspaceItem()
        const currentId = resolveCurrentWorkspace(sessionsSnapshot(ctx), workspacesSnapshot(ctx), ctx).currentId
        return resolveKnowledgeResourceSession({
          doc,
          currentSessionId: currentId,
          workspaceRoot: workspace?.path ?? mapData.getSnapshot().workspaceRoot,
          sessions: sessionRowsNow(),
        })
      }

      /**
       * Native `dsh-resource://file/session/...` address of a knowledge doc ('' if none).
       * Absolute paths are preferred (docs/usage.md#knowledge): the
       * native file resource accepts them unconditionally, and absolute addresses also
       * make the preview's `absolutePath` action prop available on the first frame.
       */
      function nativeAddressForDoc(doc) {
        const workspace = mapWorkspaceItem()
        const root = workspace?.path ?? mapData.getSnapshot().workspaceRoot
        const rawPath = doc?.path ?? doc?.file ?? ''
        const absolutePath = toWorkspaceAbsolutePath(root, rawPath)
        const path = absolutePath !== '' ? absolutePath : relativeKnowledgePath(root, doc)
        return nativeFileResourceAddress(knowledgeSessionIdFor(doc), path)
      }

      /** True when the plugin's full-screen map panel owns the main area. */
      function mapPanelActive() {
        try {
          return ctx?.layout?.panelInfo?.getSnapshot?.()?.activePanelId === PANEL_ID
        } catch {
          return false
        }
      }

      const waitTick = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

      /**
       * Open one `dsh-resource://` address in the native right sidebar, retrying after
       * leaving our full-screen map panel when needed. Never throws.
       */
      async function openNativeAddress(address) {
        const sidebarRight = sidebarRightService()
        if (!sidebarRight || typeof sidebarRight.openResource !== 'function') return { ok: false, reason: 'unavailable' }
        if (typeof address !== 'string' || address === '') return { ok: false, reason: 'no-address' }
        const attempt = () => {
          try {
            const result = sidebarRight.openResource(address, { params: { line: 1 } })
            if (result && typeof result.then === 'function') {
              result.catch((error) => console.info('[dsh-session-mapper] openResource rejected:', error?.message ?? error))
            }
            return undefined
          } catch (error) {
            return error
          }
        }
        let firstError = attempt()
        if (!firstError) return { ok: true, address }
        // The one known recoverable failure: our full-screen map panel unmounts the
        // conversation, so the native controller has no on-screen session. Leave the map
        // (same session) and retry until the conversation surface mounts again.
        const recoverable = /no session surface|not mounted|no session/i.test(String(firstError?.message ?? ''))
        if (mapPanelActive() && recoverable) {
          try {
            ctx.layout.selectPanel(null)
          } catch (error) {
            console.warn('[dsh-session-mapper] leave map panel for native preview failed:', error)
          }
          for (let retry = 0; retry < 10; retry += 1) {
            await waitTick(60)
            const error = attempt()
            if (!error) return { ok: true, address, via: 'chat-panel' }
            firstError = error
          }
        }
        return { ok: false, reason: firstError?.message ?? String(firstError), error: firstError }
      }

      /**
       * Open a knowledge document in the NATIVE right-sidebar document preview
       * (spec §1.3/§5). Never throws: `{ok, address}` or `{ok:false, reason}` so the
       * caller can offer the editor fallback (spec §4).
       */
      async function openNativeKnowledgeDocument(doc) {
        const address = nativeAddressForDoc(doc)
        if (address === '') return { ok: false, reason: 'no-address' }
        return openNativeAddress(address)
      }

      /** Locate a knowledge doc: Host map snapshot first, then `knowledge.read`. */
      async function findKnowledgeDoc(id) {
        const cached = mapData.getSnapshot().knowledge.find((doc) => doc?.id === id)
        if (cached) return { doc: cached, workspaceRoot: mapWorkspaceRoot() }
        try {
          const value = await readKnowledgeDoc(id)
          return value
        } catch (error) {
          return { doc: undefined, workspaceRoot: mapWorkspaceRoot(), error }
        }
      }

      /** `knowledge.read` for one id; throws a readable error. */
      async function readKnowledgeDoc(id) {
        const workspace = mapWorkspaceItem()
        if (!workspace?.path) {
          const error = new Error(t('notReady'))
          error.code = 'E_NO_WORKSPACE'
          throw error
        }
        const value = await rpc.call('knowledge.read', { workspaceRoot: workspace.path, id }, { timeoutMs: HOST_TIMEOUT_MS })
        return { doc: { ...(value ?? {}), id }, workspaceRoot: workspace.path }
      }

      /**
       * Background default-title work of the latest fork (docs/usage.md#fork-titles-and-lineage).
       * The map jump must never wait for it; tests and `dispose()` can await it so a
       * late native rename never races a torn-down plugin.
       * @type {Promise<unknown>}
       */
      let pendingTitleWork = Promise.resolve()

      // ---- canvas 「增加已有知识」 helpers (docs/usage.md#bring-in-existing-markdown) ----
      /** Coerce a stored anchor to `{clientX, clientY, worldX, worldY}` (or null). */
      const normalizeCanvasAnchor = (anchor) => {
        if (!anchor || typeof anchor !== 'object') return null
        const worldX = Number(anchor.worldX)
        const worldY = Number(anchor.worldY)
        if (!Number.isFinite(worldX) || !Number.isFinite(worldY)) return null
        const clientX = Number(anchor.clientX)
        const clientY = Number(anchor.clientY)
        return {
          clientX: Number.isFinite(clientX) ? clientX : 0,
          clientY: Number.isFinite(clientY) ? clientY : 0,
          worldX,
          worldY,
        }
      }

      /**
       * World anchor of a canvas screen point, defaulting to the canvas centre. Reads
       * the live pan/zoom from the mounted map (`deps.mapController`), falling back to
       * the last published view when the panel is closed.
       */
      const canvasAnchorAt = (options = {}) => {
        const controller = deps.mapController?.current
        const rect = controller?.getRect?.() ?? null
        const view = controller?.getView?.() ?? deps.viewInfo?.current ?? { x: 0, y: 0, zoom: 1 }
        const clientX = Number.isFinite(options.x) ? options.x : rect ? rect.left + rect.width / 2 : 0
        const clientY = Number.isFinite(options.y) ? options.y : rect ? rect.top + rect.height / 2 : 0
        const wanted = { clientX, clientY }
        const direct = normalizeCanvasAnchor({ ...wanted, worldX: options.worldX, worldY: options.worldY })
        if (direct) return direct
        return canvasAnchorOf({ clientX, clientY, rect: rect ?? {}, view })
      }

      // ---- smart native-list expansion ------------------------------------------
      //
      // The native Workspace browser keeps its own group-expansion state in the
      // `ui-workspace` viewing store (`groupExpansion`, persisted as
      // `dsh.workspace.view.v5`), and exposes the write path on the `uiWorkspace`
      // service (`uiWorkspace.view.setGroupExpanded`). We never render that list, so
      // the only safe integration point is: right before we dispose our tree entry
      // (i.e. when the native list is about to mount), write the desired state for
      // every workspace. The official component then mounts already correct — no
      // flash, no DOM poking, no Host RPC.
      //
      // The write path is an implementation detail of DSH, not a documented API, so
      // it is capability-probed and degrades to "leave everything as it was".
      // See docs/usage.md#sidebar-tree
      let lastNativeExpansion = null

      /** Resolve the native browser's expansion write path, if this DSH build has one. */
      function nativeExpansionView() {
        let view
        try {
          view = ctx?.get?.('uiWorkspace')?.view
        } catch {
          view = undefined
        }
        return view !== null && typeof view === 'object' && typeof view.setGroupExpanded === 'function' ? view : undefined
      }

      /**
       * Expand exactly the workspaces that still need the user and fold the rest.
       *
       * @param {{enabled?:boolean, keepCurrent?:boolean, reason?:string}} [options]
       * @returns {{supported:boolean, applied:boolean, reason:string, groups:Array,
       *   expandedWorkspaceIds:string[], collapsedWorkspaceIds:string[],
       *   activeWorkspaceIds:string[], failures:number, at?:number}}
       */
      function applySmartNativeExpansion(options = {}) {
        const prefs = prefsStore.getSnapshot()
        const enabled = options.enabled ?? prefs.smartNativeExpansion !== false
        const keepCurrent = options.keepCurrent ?? prefs.smartNativeKeepCurrent === true
        const view = nativeExpansionView()
        const snapshot = workspacesSnapshot(ctx)
        const workspaces = Array.isArray(snapshot.items) ? snapshot.items : []
        const empty = {
          supported: view !== undefined,
          applied: false,
          groups: [],
          expandedWorkspaceIds: [],
          collapsedWorkspaceIds: [],
          activeWorkspaceIds: [],
          failures: 0,
        }
        if (view === undefined) return { ...empty, reason: 'unsupported' }
        if (!enabled) return { ...empty, reason: 'disabled' }
        if (workspaces.length === 0) return { ...empty, reason: 'no-workspaces' }

        let unreadIds = []
        try {
          const snapshotUnread = deps.unreadStore?.compute?.()
          unreadIds = Array.isArray(snapshotUnread?.ids) ? snapshotUnread.ids : []
        } catch {
          unreadIds = []
        }
        const keepCurrentWorkspaceId = keepCurrent
          ? resolveCurrentWorkspace(sessionsSnapshot(ctx), snapshot, ctx).item?.workspaceId
          : undefined
        const plan = computeSmartWorkspaceExpansion({
          workspaces,
          sessionsById: sessionsSnapshot(ctx).byId ?? {},
          statusSnapshot: sessionStatusSnapshotOf(ctx),
          unreadSessionIds: unreadIds,
          archivedSessionIds: snapshot.archivedSessionIds ?? [],
          keepCurrentWorkspaceId,
        })
        let failures = 0
        for (const group of plan.groups) {
          try {
            view.setGroupExpanded(group.workspaceId, group.expanded)
          } catch (error) {
            failures += 1
            console.warn('[dsh-session-mapper] native group expansion failed:', group.workspaceId, error)
          }
        }
        lastNativeExpansion = {
          supported: true,
          applied: true,
          reason: options.reason ?? 'switch-to-native',
          failures,
          at: Date.now(),
          ...plan,
        }
        return lastNativeExpansion
      }

      const actions = {
        openMap() {
          const attempt = (retry) => {
            try {
              ctx.layout.selectPanel(PANEL_ID)
            } catch (error) {
              // Cold boot race: the layout shell may not have declared/registered the
              // keyed `main` entry for the very first tick. Retry once, then report.
              if (retry) {
                setTimeout(() => attempt(false), 80)
                return
              }
              ui.alert({ title: t('panel'), message: String(error?.message ?? error) })
            }
          }
          attempt(true)
        },
        backToChat() {
          try {
            ctx.layout.selectPanel(null)
          } catch (error) {
            console.warn('[dsh-session-mapper] back to chat failed:', error)
          }
        },
        openSession(sessionId) {
          if (!sessionId) return
          try {
            uiWorkspace()?.openSession?.(sessionId)
            // uiWorkspace.openSession reveals the chat panel itself; repeat the switch
            // defensively so a double-click always lands on the conversation UI even if
            // the target session was already the current one.
            ctx.layout.selectPanel(null)
          } catch (error) {
            ui.alert({ title: t('open'), message: String(error?.message ?? error) })
          }
        },
        openArchivedSession(sessionId) {
          const row = sessionsSnapshot(ctx).byId?.[sessionId]
          const archived = new Set(workspacesSnapshot(ctx).archivedSessionIds ?? [])
          if (!archived.has(sessionId)) return actions.openSession(sessionId)
          ui.confirm({
            title: t('archivedOpenTitle'),
            message: `${t('archivedOpenBody')}\n${titleOf(row)}`,
            confirmText: t('archivedOpenConfirm'),
            cancelText: t('cancel'),
          }).then(async (confirmed) => {
            if (!confirmed) return
            try {
              await uiWorkspace()?.unarchiveSession?.(sessionId)
              actions.openSession(sessionId)
              ui.toast(t('toastUnarchived'))
            } catch (error) {
              ui.alert({ title: t('archivedOpenTitle'), message: String(error?.message ?? error) })
            }
          })
        },
        /**
         * Single reversible sidebar-mode switch (tree ⇄ native) used by every entry
         * point: the persistent footer toggle, the tree header button, the settings
         * radio and the map toolbar. Switching to native always offers an 8s undo
         * toast ("restore session tree"), so a mis-click is recoverable even after the
         * tree (and its own header button) has been disposed.
         *
         * Switching to native first tidies the native list's Workspace groups (smart
         * expansion, see `applySmartNativeExpansion`) so the official component mounts
         * with the final state instead of flashing "everything expanded".
         *
         * Returns the mode that is in effect afterwards ('tree' | 'native').
         */
        setSidebarMode(mode) {
          const wanted = mode === 'native' ? 'native' : 'tree'
          const modeNow = () => (prefsStore.getSnapshot().sidebarMode === 'native' ? 'native' : 'tree')
          const before = modeNow()
          if (wanted === 'native') {
            try {
              applySmartNativeExpansion()
            } catch (error) {
              // Never block the switch: an unusable write path keeps the native list as-is.
              console.warn('[dsh-session-mapper] smart native expansion failed:', error)
            }
          }
          try {
            deps.treeController?.setMode(wanted)
          } catch (error) {
            console.warn('[dsh-session-mapper] sidebar mode switch failed:', error)
            try {
              deps.treeController?.setMode('native')
            } catch {
              prefsStore.set({ sidebarMode: 'native' })
            }
            ui.toast(String(error?.message ?? error))
            return modeNow()
          }
          if (before !== wanted) {
            if (wanted === 'native') {
              ui.toast(t('toastSidebarNative'), {
                durationMs: 8000,
                action: { label: t('toastRestoreTree'), onClick: () => actions.setSidebarMode('tree') },
              })
            } else {
              ui.toast(t('toastSidebarTree'))
            }
          }
          return modeNow()
        },
        /** Re-run the smart expansion without switching mode (harness / settings preview). */
        smartNativeExpansion(options) {
          try {
            return applySmartNativeExpansion(options ?? {})
          } catch (error) {
            console.warn('[dsh-session-mapper] smart native expansion failed:', error)
            return { supported: false, applied: false, reason: 'error', error: String(error?.message ?? error) }
          }
        },
        /** Force every native Workspace group open/closed (harness baseline for assertions). */
        nativeGroupsExpanded(value) {
          const view = nativeExpansionView()
          if (view === undefined) return { supported: false, applied: false, count: 0 }
          const workspaces = workspacesSnapshot(ctx).items ?? []
          let count = 0
          for (const workspace of workspaces) {
            try {
              view.setGroupExpanded(workspace.workspaceId, value === true)
              count += 1
            } catch (error) {
              console.warn('[dsh-session-mapper] native group expansion failed:', workspace.workspaceId, error)
            }
          }
          return { supported: true, applied: true, count }
        },
        openSettings() {
          ui.pushDialog({ type: 'settings', props: { title: t('settingsTitle') } })
        },
        // ---- fork -----------------------------------------------------------------
        /**
         * Unified fork flow (docs/usage.md#fork-titles-and-lineage):
         *   1. native fork with `increaseTitle:false` (never "<parent> (1)");
         *   2. **open the child immediately** — the jump must not wait for title work;
         *   3. Host `fork.childCreated` default title + native rename run in the
         *      background (local template fallback), so the title lands a moment later.
         *
         * Why the title is off the critical path: `fork.childCreated` de-duplicates the
         * default title against every session in the workspace, which replays up to
         * `MAX_TITLE_SCAN_SESSIONS` (100) session logs. On a 100-session workspace that
         * measured 4.4–4.7 s per fork; awaiting it before `openSession` was why the map
         * stayed on screen ~5 s after the child card had already appeared (a manual
         * double-click, which calls the synchronous `openSession`, was instant).
         *
         * `options.open === false` (the `__dsm_test.fork` harness helper) and
         * `options.awaitTitle === true` still await the title, so assertions on the
         * child title stay stable.
         */
        async doFork(sessionId, options = {}) {
          const openChild = options.open !== false
          let childId
          try {
            childId = await sessionsService().fork({ sessionId, increaseTitle: false })
          } catch (error) {
            if (options.throwOnError === true) throw error
            await actions.showForkError(error)
            return { childId: undefined, error }
          }
          const parentRow = sessionsSnapshot(ctx).byId?.[sessionId]
          const parentTitle = parentTitleOf(parentRow)
          const workspace = workspaceOfSession(sessionsSnapshot(ctx), workspacesSnapshot(ctx), sessionId) ?? currentWorkspaceItem()
          // Record fork lineage ourselves: DSH >= 0.2.2 ordinary forks no longer
          // write `parentSession`, so the client snapshot has no `parentId` and the
          // map/tree would otherwise show this child as a workspace-root node
          // (docs/architecture.md#compatibility). Non-blocking: the fork already happened.
          // The workspace root is passed explicitly because the map store may not have
          // loaded yet when a fork happens (map panel never opened) — without it the
          // record would be dropped and the child would lose its parent on reload.
          mapData.recordForkParent(childId, sessionId, workspace?.path)
          ui.toast(t('toastForked'))
          // 2) The child exists now: switch to it before any title work. `openSession`
          //    is synchronous in DSH 0.2.x (retain + reveal); a promise, if a future
          //    build returns one, is handled without re-introducing the wait.
          if (openChild) {
            try {
              const opened = uiWorkspace()?.openSession?.(childId)
              if (opened && typeof opened.catch === 'function') {
                opened.catch((error) => console.warn('[dsh-session-mapper] open child session failed:', error))
              }
            } catch (error) {
              console.warn('[dsh-session-mapper] open child session failed:', error)
            }
          }
          // 3) Default title + native rename, off the critical path.
          const titleWork = (async () => {
            const defaultTitle = await resolveChildDefaultTitle({
              workspaceRoot: workspace?.path,
              sessionIds: workspace?.sessionIds,
              childId,
              parentId: sessionId,
              parentTitle,
            })
            try {
              await renameSessionTitle(ctx, childId, defaultTitle)
            } catch (error) {
              // Never surface a rename failure as a fork failure: console + toast only.
              console.warn('[dsh-session-mapper] rename forked child failed:', error)
              try {
                ui.toast(t('forkRenameFailed'))
              } catch {
                /* ignore */
              }
            }
            return defaultTitle
          })()
          pendingTitleWork = titleWork.catch(() => undefined)
          if (openChild && options.awaitTitle !== true) return { childId, defaultTitle: undefined }
          const defaultTitle = await titleWork
          return { childId, defaultTitle }
        },
        /**
         * Await the background default-title work started by the latest **UI** fork
         * (the map `＋` / tree menu path). The UI path returns as soon as the child is
         * opened; tests and acceptance use this to observe the title without racing it.
         * @returns {Promise<unknown>} settles when the pending title work does
         */
        settleTitles() {
          return pendingTitleWork
        },
        async showForkError(error) {
          const code = error?.rpcError?.code ?? error?.code ?? 'unknown'
          const message = error?.rpcError?.message ?? error?.message ?? String(error)
          let text = t('forkFailed', { message })
          if (code === 'session/migration-required' || code === 'session/migration-required') text = t('forkMigration')
          else if (code === 'session/fork-unavailable') text = t('forkUnavailable')
          else if (code === 'session/workspace-attach-failed') text = t('forkAttachFailed')
          else if (code === 'E_BUSY') text = `${message}`
          await ui.alert({ title: t('forkTitle'), message: text, detail: code !== 'unknown' ? `code: ${code}` : undefined })
        },
        async forkWithValidation(sessionId) {
          const row = sessionsSnapshot(ctx).byId?.[sessionId]
          if (!row) {
            await ui.alert({ title: t('forkTitle'), message: t('forkNoSession') })
            return
          }
          const archived = new Set(workspacesSnapshot(ctx).archivedSessionIds ?? [])
          if (row.formatStatus === 'migration-required') {
            await ui.alert({ title: t('forkTitle'), message: t('forkMigration') })
            return
          }
          if (row.blank === true) {
            const choice = await new Promise((resolve) => {
              ui.pushDialog({ type: 'fork-blank', props: {}, resolve })
            })
            if (choice === 'empty-child') {
              const workspace = workspaceOfSession(sessionsSnapshot(ctx), workspacesSnapshot(ctx), sessionId) ?? currentWorkspaceItem()
              try {
                uiWorkspace()?.startSession?.(workspace?.workspaceId)
                ui.toast(t('toastEmptyChild'))
              } catch (error) {
                await ui.alert({ title: t('forkTitle'), message: String(error?.message ?? error) })
              }
            }
            return
          }
          if (archived.has(sessionId)) {
            const confirmed = await ui.confirm({
              title: t('forkArchivedTitle'),
              message: t('forkArchivedBody'),
              confirmText: t('confirm'),
              cancelText: t('cancel'),
            })
            if (!confirmed) return
          }
          await actions.doFork(sessionId)
        },
        // ---- knowledge ------------------------------------------------------------
        openGenerateForSession(sessionId) {
          const row = sessionsSnapshot(ctx).byId?.[sessionId]
          const workspace = workspaceOfSession(sessionsSnapshot(ctx), workspacesSnapshot(ctx), sessionId) ?? currentWorkspaceItem()
          if (!workspace?.path) {
            ui.alert({ title: t('generateTitle'), message: t('notReady') })
            return
          }
          ui.pushDialog({
            type: 'knowledge-generate',
            props: {
              title: t('generateTitle'),
              workspaceRoot: workspace.path,
              sourceKind: 'session',
              sourceId: sessionId,
              sourceTitle: titleOf(row) || sessionId,
            },
          })
        },
        openGenerateForKnowledge(node) {
          const workspace = mapWorkspaceItem()
          if (!workspace?.path) {
            ui.alert({ title: t('generateTitle'), message: t('notReady') })
            return
          }
          ui.pushDialog({
            type: 'knowledge-generate',
            props: {
              title: t('generateTitle'),
              workspaceRoot: workspace.path,
              sourceKind: 'knowledge',
              sourceId: node.id,
              sourceTitle: node.title,
            },
          })
        },
        /** Knowledge editor (the old preview action now opens the editor). */
        openKnowledgeEditor(payload) {
          const input = payload ?? {}
          const draft = input.draft ?? {}
          const draftTitle = input.draftTitle ?? draft.title ?? input.title ?? ''
          const markdown = typeof input.markdown === 'string' ? input.markdown : draft.markdown
          // Title field vs. dialog header: a draft editor is titled "save generated
          // knowledge", an existing entry "edit knowledge entry" (the field itself is
          // prefilled from the generated/read document title).
          const headerTitle = input.editorTitle ?? (input.knowledgeId ? t('knowledgeEditorTitle') : t('knowledgeDraftEditorTitle'))
          ui.pushDialog({
            type: 'knowledge-preview',
            props: {
              title: headerTitle,
              draftTitle,
              draft: input.draft ?? { title: draftTitle, markdown: markdown ?? '' },
              draftId: input.draftId,
              knowledgeId: input.knowledgeId,
              knowledgePath: input.knowledgePath ?? input.node?.path,
              markdown,
              nativeAddress: input.nativeAddress,
              source: input.source,
              tags: input.tags,
              usage: input.usage,
              workspaceRoot: input.workspaceRoot ?? mapWorkspaceRoot(),
              hint: input.hint,
              errorText: input.errorText,
              readonly: input.readonly === true,
            },
          })
        },
        /** Backwards-compatible alias of the removed preview dialog (UX v2 editor). */
        openKnowledgePreview(payload) {
          const input = payload ?? {}
          actions.openKnowledgeEditor({
            draft: input.draft ?? { title: input.node?.title ?? input.title ?? '', markdown: input.markdown ?? '' },
            draftId: input.draftId,
            source: input.source,
            usage: input.usage,
            markdown: input.markdown,
            workspaceRoot: input.workspaceRoot,
            knowledgePath: input.node?.path,
            readonly: input.readonly === true,
          })
        },
        /**
         * Double-click / "Open knowledge" (UX v2 §1.3): open the NATIVE right-sidebar
         * document preview. Opening also clears the knowledge unread dot. When the
         * native preview is unavailable, fall back to the plugin editor (spec §4).
         */
        async openKnowledge(id) {
          if (typeof id !== 'string' || id === '') return { ok: false }
          if (isPendingKnowledgeId(id)) {
            ui.toast(t('toastKnowledgeGenerating'))
            return { ok: false, pending: true }
          }
          const workspace = mapWorkspaceItem()
          if (!workspace?.path) {
            await ui.alert({ title: t('openKnowledge'), message: t('notReady') })
            return { ok: false }
          }
          const found = await findKnowledgeDoc(id)
          let doc = found.doc
          let markdown
          if (doc) {
            // "opened = read": the green dot goes away as soon as the reader opens.
            deps.knowledgeUnreadStore?.clear?.(id)
            const opened = await openNativeKnowledgeDocument(doc)
            if (opened.ok) return { ok: true, id, native: true, address: opened.address, ...(opened.via ? { via: opened.via } : {}) }
            console.info('[dsh-session-mapper] native knowledge preview unavailable:', opened.reason)
          }
          // Fallback: fetch the body (for the editor) and tell the user why.
          try {
            const value = await readKnowledgeDoc(id)
            doc = { ...value.doc }
            markdown = value.doc.markdown
          } catch (error) {
            if (!doc) {
              await ui.alert({ title: t('openKnowledge'), message: t('readFailed', { message: error?.message ?? String(error) }) })
              return { ok: false, error }
            }
          }
          ui.toast(t('toastNativePreviewUnavailable'))
          actions.openKnowledgeEditor({
            knowledgeId: id,
            title: doc?.title ?? t('previewTitle'),
            markdown: typeof markdown === 'string' ? markdown : '',
            knowledgePath: doc?.path,
            source: doc?.source ?? { kind: 'knowledge', id, title: doc?.title },
            workspaceRoot: workspace.path,
            nativeAddress: doc ? nativeAddressForDoc(doc) : undefined,
          })
          return { ok: true, id, editor: true }
        },
        /** Card context-menu / native doc-action entry point into the editor. */
        async editKnowledge(node) {
          if (!node || typeof node.id !== 'string' || node.id === '') return { ok: false }
          if (node.pending === true || isPendingKnowledgeId(node.id)) {
            ui.toast(t('toastKnowledgeGenerating'))
            return { ok: false, pending: true }
          }
          const workspace = mapWorkspaceItem()
          if (!workspace?.path) {
            await ui.alert({ title: t('editKnowledge'), message: t('notReady') })
            return { ok: false }
          }
          try {
            const value = await rpc.call('knowledge.read', { workspaceRoot: workspace.path, id: node.id }, { timeoutMs: HOST_TIMEOUT_MS })
            const doc = { ...(value ?? {}), id: node.id }
            deps.knowledgeUnreadStore?.clear?.(node.id)
            actions.openKnowledgeEditor({
              knowledgeId: node.id,
              title: doc.title ?? node.title,
              markdown: doc.markdown ?? '',
              knowledgePath: doc.path ?? node.path,
              source: doc.source ?? node.source,
              workspaceRoot: workspace.path,
              nativeAddress: nativeAddressForDoc(doc),
            })
            return { ok: true, id: node.id }
          } catch (error) {
            await ui.alert({ title: t('editKnowledge'), message: t('readFailed', { message: error?.message ?? String(error) }) })
            return { ok: false, error }
          }
        },
        /**
         * Native document-preview header action (`sidebar.right.tab.document.actions`):
         * map the (absolute or workspace-relative) path back to the knowledge entry and
         * open the plugin editor.
         */
        async editKnowledgeByPath(path) {
          if (typeof path !== 'string' || path.trim() === '') return { ok: false }
          const workspace = mapWorkspaceItem()
          if (!workspace?.path) {
            ui.toast(t('notReady'))
            return { ok: false }
          }
          // The native preview may expose either spelling; compare absolute and
          // workspace-relative forms so the Host path spelling never matters.
          const wantedAbsolute = normPath(toWorkspaceAbsolutePath(workspace.path, path))
          const wantedRelative = normPath(relativeKnowledgePath(workspace.path, { path }))
          const docs = mapData.getSnapshot().knowledge
          const doc = docs.find(
            (entry) =>
              normPath(entry?.path) === wantedAbsolute ||
              normPath(relativeKnowledgePath(workspace.path, entry)) === wantedRelative,
          )
          if (!doc) {
            ui.toast(t('knowledgeNotFound'))
            return { ok: false }
          }
          return actions.editKnowledge({ ...doc, kind: 'knowledge' })
        },
        /** Re-open the native preview after an edit so the rendered markdown refreshes. */
        refreshNativePreview(address) {
          if (typeof address !== 'string' || address === '') return false
          // Same navigation path as reading a card: if the editor was opened from the
          // map panel, reveal the chat/right sidebar first (the session is unchanged).
          void openNativeAddress(address)
          return true
        },
        /**
         * Right-click a native chat `.md` link → adopt it as knowledge of this session
         * (spec §5). The Host copies/annotates the file; the map then refreshes.
         */
        async adoptKnowledge(input = {}) {
          const workspace = currentWorkspaceItem()
          if (!workspace?.path) {
            await ui.alert({ title: t('adoptKnowledge'), message: t('notReady') })
            return { ok: false }
          }
          const path = String(input.path ?? '').trim()
          if (path === '') return { ok: false }
          const currentId = resolveCurrentWorkspace(sessionsSnapshot(ctx), workspacesSnapshot(ctx), ctx).currentId
          const sessionId =
            (typeof input.sessionId === 'string' && input.sessionId !== '' ? input.sessionId : undefined) ??
            currentId ??
            sessionRowsNow().find((row) => row && row.blank !== true)?.id
          try {
            const value = await rpc.call(
              'knowledge.adopt',
              { workspaceRoot: workspace.path, path, ...(sessionId ? { sessionId } : {}) },
              { timeoutMs: HOST_TIMEOUT_MS },
            )
            ui.toast(t('toastAdopted'))
            await mapData.load({ force: true })
            mapData.refreshIndex()
            if (value?.id) {
              deps.knowledgeUnreadStore?.mark?.(value.id, Date.now())
              if (value?.copied === true) console.info('[dsh-session-mapper] adopted knowledge copied into the knowledge dir')
            }
            return { ok: true, id: value?.id, title: value?.title, copied: value?.copied === true, path: value?.path }
          } catch (error) {
            // Host not ready yet (old Host / E_NOT_FOUND / E_SOURCE): degrade to a toast.
            const message = errorTextOf(error, t)
            ui.toast(t('adoptFailed', { message }), { durationMs: 8000 })
            return { ok: false, error }
          }
        },
        // ---- canvas right-click → add existing knowledge ------------------------
        /**
         * Canvas context menu (§1.1): exactly ONE item — 「增加已有知识」. Shared by the
         * real `contextmenu` listener and `__dsm_test.ui.openCanvasMenu()`, so the
         * acceptance harness exercises the production path (single menu source).
         */
        openCanvasMenu(options = {}) {
          const anchor = canvasAnchorAt(options)
          const items = canvasMenuItems({
            label: t('addExistingKnowledge'),
            anchor,
            onSelect: (selected) => actions.openAddExistingKnowledge(selected),
          })
          ui.openMenu({ x: anchor.clientX, y: anchor.clientY, kind: 'canvas', items })
          return {
            ok: true,
            anchor,
            items: items.map((item) => ({ id: item.id, label: item.label, menuAction: item.menuAction })),
          }
        },
        /**
         * Open the picker dialog for an anchor captured by the canvas context menu and
         * start its browsing session right away (restores the last directory, else
         * 「此电脑」) so the listing is already there when the dialog paints.
         */
        openAddExistingKnowledge(anchor) {
          const workspaceRoot = mapWorkspaceItem()?.path
          if (!workspaceRoot) {
            ui.toast(t('notReady'))
            return { ok: false }
          }
          const id = ui.pushDialog({
            type: 'knowledge-pick',
            props: {
              title: t('pickKnowledgeTitle'),
              workspaceRoot,
              anchor: normalizeCanvasAnchor(anchor) ?? canvasAnchorAt({}),
            },
          })
          void deps.browseStore?.open?.({ dialogId: id, workspaceRoot })
          return { ok: true, dialogId: id }
        },
        /**
         * `fs.browse` for the picker (§2.1): `{path?, workspaceRoot?}`; an empty/omitted
         * `path` asks for the drive list (roots mode). Failures are returned, never thrown.
         */
        async browseFiles(options = {}) {
          const empty = {
            mode: 'roots',
            path: '',
            parent: null,
            roots: [],
            shortcuts: [],
            entries: [],
            truncated: false,
            scanned: 0,
          }
          const workspaceRoot =
            typeof options.workspaceRoot === 'string' && options.workspaceRoot !== ''
              ? options.workspaceRoot
              : mapWorkspaceItem()?.path
          if (!workspaceRoot) return { ok: false, error: new Error(t('notReady')), ...empty }
          const path = String(options.path ?? '').trim()
          try {
            const value = await rpc.call(
              'fs.browse',
              { ...(path !== '' ? { path } : {}), workspaceRoot },
              { timeoutMs: HOST_TIMEOUT_MS },
            )
            return { ok: true, ...normalizeBrowsePayload(value) }
          } catch (error) {
            return { ok: false, error, ...empty }
          }
        },
        /**
         * 「增加已有知识」 placement pipeline (§1.3/§1.4):
         * `knowledge.adopt` → `map.load({force:true})` → `queueSaveNode` → `flushSave`
         * → select + toast. The order is load-bearing: queueing BEFORE the load would be
         * overwritten by the Host snapshot and the card would jump.
         *
         * `sessionId` is deliberately not sent — a card added on the canvas has no source
         * session (`source:null`), so it hangs off the workspace root and stays
         * attachable by dragging it onto a session card.
         *
         * @returns {Promise<{ok:boolean, id?:string, position?:{x:number,y:number}, existed?:boolean, error?:unknown}>}
         */
        async addExistingKnowledge(input = {}) {
          const workspace = mapWorkspaceItem()
          const workspaceRoot =
            typeof input.workspaceRoot === 'string' && input.workspaceRoot !== '' ? input.workspaceRoot : workspace?.path
          const path = String(input.path ?? '').trim()
          if (!workspaceRoot || path === '') {
            return { ok: false, id: undefined, position: null, existed: false, error: new Error(t('pickKnowledgeInvalidPath')) }
          }
          const anchor = normalizeCanvasAnchor(input.anchor) ?? canvasAnchorAt({})
          const position = knowledgePlacementOf(anchor)
          const allowExternal = isExternalKnowledgePath(path, workspaceRoot)
          let value
          try {
            value = await rpc.call(
              'knowledge.adopt',
              { workspaceRoot, path, ...(allowExternal ? { allowExternal: true } : {}) },
              { timeoutMs: HOST_TIMEOUT_MS },
            )
          } catch (error) {
            return { ok: false, id: undefined, position: null, existed: false, error }
          }
          const id = typeof value?.id === 'string' ? value.id : ''
          if (id === '') {
            return { ok: false, id: undefined, position: null, existed: false, error: new Error(t('knowledgeNotFound')) }
          }
          const nodeKey = `knowledge:${id}`
          // Arm the map's "user interacted" flag BEFORE the reload: the auto-focus
          // effect would otherwise re-fit the view and push the new card off screen.
          const controller = deps.mapController?.current
          controller?.markInteracted?.()
          await mapData.load({ force: true })
          const snapshot = mapData.getSnapshot()
          const saved = snapshot.layout?.nodes?.[nodeKey]
          const existed =
            Array.isArray(snapshot.knowledge) &&
            snapshot.knowledge.some((doc) => doc?.id === id) &&
            Boolean(saved) &&
            Number.isFinite(saved?.x) &&
            Number.isFinite(saved?.y)
          let attachedTo = null
          if (!existed) {
            // Default parent = the nearest card (field feedback): tying a new
            // knowledge card to the far-away workspace root produced a very long dashed
            // line. The manual parent always wins over the frontmatter `source` edge, and
            // the card keeps the click position (a hand-positioned child is not auto-laid
            // out), so the edge stays short. Users can drag it anywhere afterwards.
            const graph = deps.liveGraph?.current
            const autoParent = knowledgeAutoParent({
              nodes: Array.isArray(graph?.nodes) ? graph.nodes : [],
              positions: deps.livePositions?.current ?? {},
              anchor,
              exclude: [nodeKey],
            })
            if (autoParent) {
              mapData.setManualParent(nodeKey, autoParent.key)
              attachedTo = autoParent
            }
            mapData.queueSaveNode(nodeKey, { x: position.x, y: position.y })
            try {
              await mapData.flushSave()
            } catch (error) {
              // layout persistence is best effort; the card is still on screen
              console.warn('[dsh-session-mapper] knowledge layout flush failed:', error)
            }
          }
          controller?.selectKey?.(nodeKey)
          controller?.bump?.()
          // Below card mode the new card would only be a dot: zoom around the click
          // point so it is visible as a card (above the threshold the view is untouched).
          controller?.promoteZoom?.(anchor, 0.95)
          if (existed) ui.toast(t('toastKnowledgeExists'))
          else if (attachedTo) ui.toast(t('toastKnowledgeAttached', { title: attachedTo.title || attachedTo.key }))
          else ui.toast(t('toastKnowledgeAdded'))
          return { ok: true, id, position, existed, attachedTo: attachedTo?.key ?? null }
        },
        /**
         * Async generation pipeline (UX v2 §2): add a placeholder card, generate, then
         * auto-save + unread. Returns immediately with the draftId so callers (dialog /
         * test harness) can observe the placeholder while the work continues.
         */
        startKnowledgeGeneration(input = {}) {
          const sourceKind = input.sourceKind === 'knowledge' ? 'knowledge' : 'session'
          const sourceId = typeof input.sourceId === 'string' ? input.sourceId : ''
          if (sourceId === '') {
            ui.toast(t('notReady'))
            return { ok: false }
          }
          const workspace =
            (sourceKind === 'session' ? workspaceOfSession(sessionsSnapshot(ctx), workspacesSnapshot(ctx), sourceId) : undefined) ??
            mapWorkspaceItem()
          const workspaceRoot = input.workspaceRoot ?? workspace?.path
          if (!workspaceRoot) {
            void ui.alert({ title: t('generateTitle'), message: t('notReady') })
            return { ok: false }
          }
          const draftId = uid('draft')
          const topic = typeof input.topic === 'string' ? input.topic.trim() : ''
          const notes = typeof input.instructions === 'string' ? input.instructions.trim() : ''
          // Placeholder first: the card must exist before the first await (spec §2).
          const pending = {
            draftId,
            title: topic,
            sourceKind,
            sourceId,
            sourceSessionId: sourceKind === 'session' ? sourceId : undefined,
            sourceTitle: input.sourceTitle,
            workspaceRoot,
            state: 'generating',
            createdAt: Date.now(),
          }
          deps.pendingStore.add(pending)
          // UX v2 §2: the placeholder card is the progress surface. Bring the map
          // forward even when the dialog was opened from the chat/sidebar menu, so the
          // card is visible the moment the dialog closes (idempotent when already open).
          try {
            actions.openMap()
          } catch {
            /* panel switch is best effort; generation continues regardless */
          }
          void (async () => {
            let draft
            try {
              const value = await rpc.call(
                'knowledge.generate',
                {
                  workspaceRoot,
                  sourceKind,
                  sourceId,
                  ...(topic ? { topic } : {}),
                  // cleared notes → NO instructions field at all (spec §1)
                  ...(notes ? { instructions: notes } : {}),
                  draftId,
                },
                { timeoutMs: GENERATE_TIMEOUT_MS },
              )
              draft = value?.draft && typeof value.draft === 'object' ? value.draft : { title: '', markdown: '' }
            } catch (error) {
              deps.pendingStore.remove(draftId)
              ui.toast(t('generateRetryHint'), { durationMs: 8000 })
              await ui.alert({ title: t('generateTitle'), message: t('generateFailed', { message: errorTextOf(error, t) }) })
              return
            }
            const saveTitle = String(draft.title ?? '').trim() || topic || t('untitled')
            const source = { kind: sourceKind, id: sourceId, ...(input.sourceTitle ? { title: input.sourceTitle } : {}) }
            const markdown = typeof draft.markdown === 'string' ? draft.markdown : ''
            try {
              const saved = await rpc.call(
                'knowledge.save',
                { workspaceRoot, draftId, source, title: saveTitle, markdown },
                { timeoutMs: HOST_TIMEOUT_MS },
              )
              actions.completeKnowledgeGeneration({ pending, saved, saveTitle, source })
            } catch (error) {
              deps.pendingStore.remove(draftId)
              // Generation succeeded but the auto-save failed: never lose content —
              // open the editor prefilled and ask the user to save (spec §4).
              actions.openKnowledgeEditor({
                draftId,
                title: saveTitle,
                markdown,
                source,
                workspaceRoot,
                hint: t('generatedPleaseSave'),
                errorText: t('saveFailed', { message: errorTextOf(error, t) }),
              })
            }
          })()
          return {
            ok: true,
            draftId,
            key: pendingKnowledgeKey(draftId),
            title: topic || t('pendingKnowledgeTitle'),
            sourceSessionId: pending.sourceSessionId,
            state: 'generating',
          }
        },
        /**
         * Success path: placeholder → real card (kept at the placeholder coordinates),
         * marked unread, data refreshed. Exposed for tests/diagnostics.
         */
        completeKnowledgeGeneration({ pending, saved, saveTitle, source }) {
          const positions = deps.livePositions?.current ?? {}
          const placeholder = pending ? positions[pending.key] : undefined
          if (pending?.draftId) deps.pendingStore.remove(pending.draftId)
          const savedId = typeof saved?.id === 'string' && saved.id !== '' ? saved.id : undefined
          if (savedId) {
            mapData.addKnowledge({
              id: savedId,
              title: typeof saved.title === 'string' && saved.title !== '' ? saved.title : saveTitle ?? t('untitled'),
              path: saved.path,
              source,
              tags: [],
              createdAt: Number.isFinite(saved.createdAt) ? saved.createdAt : Date.now(),
              updatedAt: Date.now(),
            })
            // Hand the placeholder slot to the saved node (no card jump, spec §3).
            if (placeholder && Number.isFinite(placeholder.x) && Number.isFinite(placeholder.y)) {
              mapData.queueSaveNode(`knowledge:${savedId}`, { x: Math.round(placeholder.x), y: Math.round(placeholder.y) })
            }
            deps.knowledgeUnreadStore?.mark?.(savedId, Date.now())
            ui.toast(t('toastKnowledgeSaved'))
          } else {
            ui.toast(t('toastSaved'))
          }
          // Flush the fresh node coordinates BEFORE reloading the Host snapshot: a
          // `map.load` first would replace `layout.nodes` with the pre-save Host state,
          // dropping the placeholder coordinates and letting the card jump.
          void (async () => {
            try {
              await mapData.flushSave()
            } catch {
              /* layout persistence is best effort */
            }
            await mapData.load({ force: true })
            mapData.refreshIndex()
          })()
          return { ok: true, id: savedId }
        },
        /** Harness equivalent of "open dialog → fill → confirm" (spec §3). */
        generateFromDialog(options = {}) {
          const currentId = resolveCurrentWorkspace(sessionsSnapshot(ctx), workspacesSnapshot(ctx), ctx).currentId
          const sourceKind = options.sourceKind === 'knowledge' ? 'knowledge' : 'session'
          const sourceId = typeof options.sourceId === 'string' && options.sourceId !== '' ? options.sourceId : currentId
          const row = sessionsSnapshot(ctx).byId?.[sourceId]
          const workspace = workspaceOfSession(sessionsSnapshot(ctx), workspacesSnapshot(ctx), sourceId) ?? mapWorkspaceItem()
          return actions.startKnowledgeGeneration({
            workspaceRoot: workspace?.path,
            sourceKind,
            sourceId,
            sourceTitle: options.sourceTitle ?? (titleOf(row) || sourceId),
            topic: typeof options.title === 'string' ? options.title : '',
            // omitted notes → the dialog's default prompt; explicit '' → no instructions
            instructions: typeof options.notes === 'string' ? options.notes : t('generateDefaultInstructions'),
          })
        },
        currentWorkspace() {
          return currentWorkspaceItem()
        },
        async deleteKnowledge(node) {
          const workspace = mapWorkspaceItem()
          if (!workspace?.path) return
          const confirmed = await ui.confirm({
            title: t('deleteKnowledgeTitle'),
            message: t('deleteKnowledgeBody'),
            confirmText: t('delete'),
            cancelText: t('cancel'),
            danger: true,
          })
          if (!confirmed) return
          try {
            await rpc.call('knowledge.delete', { workspaceRoot: workspace.path, id: node.id }, { timeoutMs: HOST_TIMEOUT_MS })
            ui.toast(t('toastDeleted'))
            mapData.load({ force: true })
          } catch (error) {
            await ui.alert({ title: t('deleteKnowledgeTitle'), message: String(error?.message ?? error) })
          }
        },
        /**
         * Refresh map data after any knowledge write. UX v2: saving from the plugin
         * editor must NOT jump to the full-screen map — the native right-sidebar preview
         * has to stay mounted so it can auto-refresh (map panel activation unmounts the
         * conversation). Callers that deliberately want the map can pass `showMap`.
         */
        afterKnowledgeSaved(saved, options = {}) {
          // Patch the edited entry first: the card name/path must update even when the
          // map panel is off-screen and the follow-up `map.load` is still in flight
          // (field feedback: the card kept the old name after saving a new title).
          if (saved && typeof saved.id === 'string' && saved.id !== '') {
            mapData.patchKnowledgeDoc({
              id: saved.id,
              title: typeof saved.title === 'string' ? saved.title : undefined,
              path: typeof saved.path === 'string' ? saved.path : undefined,
              updatedAt: Date.parse(saved.updatedAt) || Date.now(),
            })
          }
          mapData.load({ force: true })
          mapData.refreshIndex()
          if (saved?.id && options.showMap === true) {
            try {
              ctx.layout.selectPanel(PANEL_ID)
            } catch {
              /* ignore */
            }
          }
        },
        // ---- copy ---------------------------------------------------------------
        async copySessionMention(row) {
          const mention = sessionMention(titleOf(row), row.id)
          const ok = await copyText(mention)
          ui.toast(ok ? t('toastCopiedMention') : mention)
        },
        async copyKnowledgeMention(node) {
          const workspace = mapWorkspaceItem()
          const mention = knowledgeMention(relativeKnowledgePath(workspace?.path, node))
          const ok = await copyText(mention)
          ui.toast(ok ? `${t('toastCopiedPath')} ${mention}` : mention)
        },
        async copySessionId(sessionId) {
          const ok = await copyText(sessionId)
          ui.toast(ok ? t('toastCopiedId') : sessionId)
        },
        // ---- session list mutations ----------------------------------------------
        async renameSession(sessionId) {
          const row = sessionsSnapshot(ctx).byId?.[sessionId]
          const title = await ui.prompt({
            title: t('renameTitle'),
            message: titleOf(row),
            label: t('renameConfirm'),
            placeholder: t('renamePlaceholder'),
            value: titleOf(row),
            confirmText: t('renameConfirm'),
          })
          if (title === undefined || title === null) return
          const trimmed = String(title).trim()
          if (trimmed === '') return
          try {
            await renameSessionTitle(ctx, sessionId, trimmed)
            ui.toast(t('toastRenamed'))
          } catch (error) {
            await ui.alert({ title: t('rename'), message: String(error?.message ?? error) })
          }
        },
        async archiveSession(sessionId) {
          const row = sessionsSnapshot(ctx).byId?.[sessionId]
          if (row?.running) {
            const confirmed = await ui.confirm({
              title: t('archive'),
              message: titleOf(row),
              confirmText: t('archive'),
              cancelText: t('cancel'),
            })
            if (!confirmed) return
          }
          try {
            await uiWorkspace()?.archiveSession?.(sessionId)
            ui.toast(t('toastArchived'))
          } catch (error) {
            await ui.alert({ title: t('archive'), message: String(error?.message ?? error) })
          }
        },
        async unarchiveSession(sessionId) {
          try {
            await uiWorkspace()?.unarchiveSession?.(sessionId)
            ui.toast(t('toastUnarchived'))
          } catch (error) {
            await ui.alert({ title: t('unarchive'), message: String(error?.message ?? error) })
          }
        },
        // ---- layout / data --------------------------------------------------------
        async autoLayout() {
          const confirmed = await ui.confirm({
            title: t('confirmAutoLayoutTitle'),
            message: t('confirmAutoLayoutBody'),
            confirmText: t('autoLayout'),
            cancelText: t('cancel'),
          })
          if (!confirmed) return
          try {
            await mapData.resetLayout()
            ui.toast(t('toastAutoLayout'))
          } catch (error) {
            await ui.alert({ title: t('autoLayout'), message: String(error?.message ?? error) })
          }
        },
        async refresh(options = {}) {
          await mapData.load({ force: options.force !== false })
          mapData.refreshIndex()
          ui.toast(t('toastRefreshed'))
        },
        /** 「全部已读」toolbar action: optimistic local clear + Host `map.markAllRead`. */
        markAllRead() {
          const changed = deps.readTracker?.markAllRead?.() ?? false
          if (changed) ui.toast(t('toastMarkedAllRead'))
          return changed
        },
        /**
         * Context-menu 「标为未读」 (§8A.3): optimistic manual flag + debounced
         * `map.markUnread`. Works for the current session too.
         */
        markSessionUnread(sessionId) {
          return deps.readTracker?.requestMarkUnread?.(sessionId) ?? false
        },
        /**
         * Context-menu 「标为已读」 (§8A.3): optimistic clear (manual + auto) +
         * debounced `map.markRead{clearManual:true}`.
         */
        markSessionRead(sessionId) {
          return deps.readTracker?.requestMarkRead?.(sessionId, Date.now(), { clearManual: true }) ?? false
        },
        // ---- test-harness helpers (also used by __dsm_test) -----------------------
        /** Fresh unread snapshot for `__dsm_test.unread()` (pure rule over live data). */
        unreadNow() {
          if (deps.unreadStore?.compute) return deps.unreadStore.compute()
          return { ids: [], count: 0, byId: {}, manualIds: [] }
        },
        async mapReady() {
          await mapData.ensureLoaded()
          const snapshot = mapData.getSnapshot()
          const active = resolveCurrentWorkspace(sessionsSnapshot(ctx), workspacesSnapshot(ctx), ctx)
          const workspace = mapData.displayedWorkspaceNow()
          const onActiveWorkspace =
            Boolean(workspace.item?.path && active.item?.path) && normPath(workspace.item.path) === normPath(active.item.path)
          const graph = buildGraph({
            sessions: Object.values(sessionsSnapshot(ctx).byId ?? {}),
            workspace: workspace.item ?? {},
            archivedSessionIds: workspacesSnapshot(ctx).archivedSessionIds ?? [],
            currentSessionId: onActiveWorkspace ? active.currentId : undefined,
            blankSessionLabel: t('blankSession'),
            knowledge: snapshot.knowledge,
            references: snapshot.references,
            knowledgeLinks: snapshot.knowledgeLinks,
            pendingKnowledge: deps.pendingStore.list(),
            pendingKnowledgeTitle: t('pendingKnowledgeTitle'),
            layout: { parents: snapshot.layout?.parents ?? {}, forkParents: snapshot.layout?.forkParents ?? {} },
            options: { showSubagents: prefsStore.getSnapshot().showSubagents === true, showArchived: prefsStore.getSnapshot().showArchived !== false },
          })
          return {
            ok: !snapshot.error,
            error: snapshot.error,
            nodes: graph.nodes.map((node) => ({
              key: node.key,
              kind: node.kind,
              id: node.id,
              title: node.title,
              path: node.path,
              pending: node.pending === true,
              sourceSessionId: node.sourceSessionId,
            })),
            edges: graph.edges.map((edge) => ({
              key: edge.key,
              kind: edge.kind,
              from: edge.from,
              to: edge.to,
              wiki: edge.wiki === true,
              recorded: edge.recorded === true,
            })),
            knowledge: snapshot.knowledge,
            knowledgeLinks: snapshot.knowledgeLinks,
            knowledgeUnread: deps.knowledgeUnreadStore.getSnapshot(),
            nodeCount: graph.nodes.length,
            edgeCount: graph.edges.length,
            revision: snapshot.revision,
            workspaceRoot: snapshot.workspaceRoot,
            layoutNodes: snapshot.layout?.nodes ?? {},
            manualParents: snapshot.layout?.parents ?? {},
            forkParents: snapshot.layout?.forkParents ?? {},
            indexStatus: snapshot.indexStatus,
            fromCache: snapshot.fromCache,
          }
        },
        mapSummary() {
          const snapshot = mapData.getSnapshot()
          const active = resolveCurrentWorkspace(sessionsSnapshot(ctx), workspacesSnapshot(ctx), ctx)
          const workspace = mapData.displayedWorkspaceNow()
          const onActiveWorkspace =
            Boolean(workspace.item?.path && active.item?.path) && normPath(workspace.item.path) === normPath(active.item.path)
          const graph = buildGraph({
            sessions: Object.values(sessionsSnapshot(ctx).byId ?? {}),
            workspace: workspace.item ?? {},
            archivedSessionIds: workspacesSnapshot(ctx).archivedSessionIds ?? [],
            currentSessionId: onActiveWorkspace ? active.currentId : undefined,
            blankSessionLabel: t('blankSession'),
            knowledge: snapshot.knowledge,
            references: snapshot.references,
            knowledgeLinks: snapshot.knowledgeLinks,
            pendingKnowledge: deps.pendingStore.list(),
            pendingKnowledgeTitle: t('pendingKnowledgeTitle'),
            layout: { parents: snapshot.layout?.parents ?? {}, forkParents: snapshot.layout?.forkParents ?? {} },
            options: { showSubagents: prefsStore.getSnapshot().showSubagents === true, showArchived: prefsStore.getSnapshot().showArchived !== false },
          })
          return graph
        },
        async testGenerateKnowledge(options = {}) {
          const workspace = mapWorkspaceItem()
          if (!workspace?.path) throw new Error('no workspace')
          const draftId = options.draftId ?? uid('draft')
          const payload = {
            workspaceRoot: workspace.path,
            sourceKind: options.sourceKind ?? 'session',
            sourceId: options.sourceId,
            ...(options.topic ? { topic: options.topic } : {}),
            ...(options.instructions ? { instructions: options.instructions } : {}),
            draftId,
          }
          const value = await rpc.call('knowledge.generate', payload, { timeoutMs: GENERATE_TIMEOUT_MS })
          return { draftId, draft: value?.draft, usage: value?.usage, value }
        },
        async testSaveKnowledge(options = {}) {
          const workspace = mapWorkspaceItem()
          if (!workspace?.path) throw new Error('no workspace')
          const payload = { ...options, workspaceRoot: options.workspaceRoot ?? workspace.path }
          return rpc.call('knowledge.save', payload, { timeoutMs: HOST_TIMEOUT_MS })
        },
        mapViewInfo() {
          const view = deps.viewInfo?.current ?? { x: 0, y: 0, zoom: 1 }
          return { x: view.x, y: view.y, zoom: view.zoom }
        },
      }
      return actions
    }

    // ------------------------------------------- 12b. @ knowledge reference source
    /**
     * Build the `@` trigger source that lists the current workspace's knowledge
     * entries (docs/usage.md#mention-knowledge-in-chat).
     *
     * The source is registered through the optional `inputTriggers` service from a
     * scoped `ctx.inject`, so a host without that service keeps every other feature
     * (the registration failure is recorded on `state`, never thrown).
     *
     * Data flow: `knowledge.list {workspaceRoot}` → 5 s per-workspace cache (in-flight
     * deduped, failures cached as an empty list) → `filterKnowledgeEntries` (title or
     * path, case-insensitive, Host order preserved) → `knowledgeMentionCandidates`.
     * Picking a row returns the native `reference` insert payload, so the composer
     * produces a normal `@file` reference (no custom syntax, no LLM call).
     *
     * @param {object} ctx - client root context.
     * @param {object} deps - plugin deps (`rpc`).
     * @param {(key: string, params?: object) => string} t - locale-bound translator.
     * @returns {{source: object, state: {registered: boolean, error: string|null},
     *   candidatesFor: Function, currentWorkspaceRoot: Function, pick: Function}}
     */
    function createKnowledgeReferenceSource(ctx, deps, t) {
      /** Registration diagnostics for `__dsm_test.ui.hasKnowledgeSource()`. */
      const state = { registered: false, error: null }
      /** workspaceRoot → `{at, items}` (empty list on failure, still cached). */
      const cache = new Map()
      /** workspaceRoot → in-flight `knowledge.list` promise (dedupes concurrent menus). */
      const inflight = new Map()
      const langOf = () => (currentLocale(ctx) === 'en' ? 'en' : 'zh')

      /** The session projection only carries `{sessionId}`; the cwd lives on its row. */
      const workspaceRootOfSession = (session) => {
        const sessionId = typeof session?.sessionId === 'string' ? session.sessionId : ''
        if (sessionId === '') return ''
        const cwd = sessionsSnapshot(ctx).byId?.[sessionId]?.cwd
        return typeof cwd === 'string' ? cwd : ''
      }

      /** Harness/diagnostic variant: the current session's cwd, else the active workspace. */
      const currentWorkspaceRoot = () => {
        const active = resolveCurrentWorkspace(sessionsSnapshot(ctx), workspacesSnapshot(ctx), ctx)
        const cwd = active.currentId === undefined ? undefined : sessionsSnapshot(ctx).byId?.[active.currentId]?.cwd
        if (typeof cwd === 'string' && cwd !== '') return cwd
        return typeof active.item?.path === 'string' ? active.item.path : ''
      }

      const cachedItems = (workspaceRoot) => {
        const hit = cache.get(workspaceRoot)
        if (hit === undefined) return undefined
        if (Date.now() - hit.at >= KNOWLEDGE_LIST_CACHE_MS) {
          cache.delete(workspaceRoot)
          return undefined
        }
        return hit.items
      }

      /** `knowledge.list` with a 5 s cache; never throws (failures cache `[]`). */
      const loadItems = (workspaceRoot) => {
        const cached = cachedItems(workspaceRoot)
        if (cached !== undefined) return Promise.resolve(cached)
        const pending = inflight.get(workspaceRoot)
        if (pending !== undefined) return pending
        const request = (async () => {
          try {
            const value = await deps.rpc.call('knowledge.list', { workspaceRoot }, { timeoutMs: HOST_TIMEOUT_MS })
            const items = Array.isArray(value?.items) ? value.items : []
            cache.set(workspaceRoot, { at: Date.now(), items })
            return items
          } catch (error) {
            // Older Hosts / missing endpoints (E_UNKNOWN) are a normal degraded state:
            // the category is simply empty, the plugin keeps working.
            console.warn('[dsh-session-mapper] knowledge.list for @ menu failed:', error)
            cache.set(workspaceRoot, { at: Date.now(), items: [] })
            return []
          } finally {
            inflight.delete(workspaceRoot)
          }
        })()
        inflight.set(workspaceRoot, request)
        return request
      }

      /**
       * Candidates for one workspace (shared by the source and `__dsm_test`).
       * @param {{workspaceRoot?: string, query?: string, signal?: AbortSignal, now?: number}} input
       * @returns {Promise<Array<object>>}
       */
      const candidatesFor = async (input = {}) => {
        const workspaceRoot = typeof input.workspaceRoot === 'string' ? input.workspaceRoot : ''
        if (workspaceRoot === '') return []
        const items = await loadItems(workspaceRoot)
        if (input.signal?.aborted === true) return []
        const filtered = filterKnowledgeEntries(items, input.query)
        if (input.signal?.aborted === true) return []
        return knowledgeMentionCandidates(filtered, {
          section: t('knowledgeSection'),
          now: Number.isFinite(input.now) ? input.now : Date.now(),
          lang: langOf(),
        })
      }

      /** `onPick` outcome for one candidate value (undefined when it cannot be parsed). */
      const pick = (value) => {
        const parsed = parseKnowledgeMentionCandidate(value)
        if (parsed === undefined) return undefined
        return {
          insert: {
            source: 'reference',
            ref: parsed.mention,
            label: parsed.title,
            appearance: 'file',
            clipboardText: parsed.mention,
          },
        }
      }

      const source = {
        trigger: '@',
        name: 'session-map-knowledge',
        // `reference` sources use order 0; a negative order sorts this group first.
        order: -100,
        showGroupTitle: false,
        async candidates(session, request) {
          if (request?.quoted === true) return []
          const workspaceRoot = workspaceRootOfSession(session)
          if (workspaceRoot === '') return []
          return candidatesFor({ workspaceRoot, query: request?.query, signal: request?.signal })
        },
        onPick({ candidate } = {}) {
          return pick(candidate?.value)
        },
      }

      return { source, state, candidatesFor, currentWorkspaceRoot, pick }
    }

    // ---------------------------------------------------------------- 13. apply
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en }), 'dsh-session-mapper: dictionaries')
      const t = makeT(ctx)
      ctx.effect(injectStyles, 'dsh-session-mapper: styles')
      const rpc = makeRpc(ctx)
      const prefsStore = createPrefsStore(ctx)
      const ui = createUiStore()
      const deps = {
        ctx,
        t,
        rpc,
        ui,
        prefsStore,
        actions: undefined,
        mapData: undefined,
        treeController: undefined,
        viewInfo: { current: { x: 0, y: 0, zoom: 1 } },
        // UX v2: MapPage publishes the live card positions here so an async generation
        // completion can persist the placeholder slot for the saved knowledge node.
        livePositions: { current: {} },
        // Canvas 「增加已有知识」: MapPage publishes the current graph so the placement
        // pipeline can choose the nearest card as the new knowledge card's default parent.
        liveGraph: { current: null },
        // Canvas 「增加已有知识」: the mounted map publishes {getView, getRect, selectKey,
        // bump, promoteZoom} here so the async placement pipeline can select the new card
        // and promote the zoom without living inside the component (docs §3).
        mapController: { current: null },
      }
      const mapData = createMapData(ctx, { rpc, t, notify: (message, options) => ui.toast(message, options) })
      deps.mapData = mapData
      // ---- knowledge UX v2 stores (placeholder generations + knowledge unread) ----
      const pendingStore = createPendingKnowledgeStore()
      deps.pendingStore = pendingStore
      const knowledgeUnreadStore = createKnowledgeUnreadStore(ctx, deps)
      deps.knowledgeUnreadStore = knowledgeUnreadStore
      // ---- unread (docs/usage.md#status-waiting-and-unread): tracker writes reads, store feeds the UI,
      // sync keeps activity fresh while the map panel is closed.
      const readTracker = createReadTracker(ctx, deps)
      deps.readTracker = readTracker
      const unreadStore = createUnreadStore(ctx, deps)
      deps.unreadStore = unreadStore
      const unreadSync = createUnreadSync(ctx, deps)
      const actions = createActions(ctx, deps)
      deps.actions = actions
      // Canvas 「增加已有知识」 explorer session (docs v2 §1/§3): host-browsing state lives
      // outside React so the dialog is a pure view and the acceptance hooks can drive it.
      const browseStore = createKnowledgeBrowser({
        fetchBrowse: (input) => actions.browseFiles(input ?? {}),
        storage: typeof localStorage === 'undefined' ? null : localStorage,
      })
      deps.browseStore = browseStore

      // ---- Alt+M: toggle the full-screen session map ----------------------
      // Registered through the host shortcut service (`ctx.shortcuts`) so the chord
      // shows up in DSH's shortcut reference/settings and follows per-device bindings.
      // On Desktop (Windows/macOS) it is the requested plain Alt+M; browsers cannot
      // claim plain Alt+M, so the Web runtime uses the allowed Mod+Alt+M default.
      // While the map panel is active the same chord returns to the current session.
      // Host modals and the plugin's own dialogs block it, so it never fights a
      // dialog's own keyboard handling.
      const shortcutState = {
        id: 'session-map.toggle-map',
        registered: false,
        keys: null,
        error: null,
      }
      // The toolbar / tree buttons expose the effective chord as a tooltip.
      deps.shortcutState = shortcutState
      const registerMapShortcut = (scope) => {
        scope.effect(() => {
          try {
            const dispose = scope.shortcuts.register({
              id: shortcutState.id,
              label: () => t('shortcutToggle'),
              aliases: ['session map', 'map', 'toggle map', '会话地图', '地图'],
              defaults: {
                'desktop:windows': { code: 'KeyM', modifiers: ['alt'] },
                'desktop:macos': { code: 'KeyM', modifiers: ['alt'] },
                'web:windows': { code: 'KeyM', modifiers: ['primary', 'alt'] },
                'web:macos': { code: 'KeyM', modifiers: ['primary', 'alt'] },
              },
              regions: ['page', 'editable'],
              modals: [],
              resolve: (context) => {
                const modal = context?.modal
                if (modal !== null && modal !== undefined) return { status: 'blocked', reason: 'modal' }
                if (ui.store.getSnapshot().dialogs.length > 0) return { status: 'blocked', reason: 'dialog' }
                const activePanelId = ctx.layout?.panelInfo?.getSnapshot?.().activePanelId
                if (activePanelId === PANEL_ID) {
                  return { status: 'handled', run: () => actions.backToChat() }
                }
                return { status: 'handled', run: () => actions.openMap() }
              },
            })
            shortcutState.registered = true
            shortcutState.error = null
            return () => {
              shortcutState.registered = false
              dispose()
            }
          } catch (error) {
            // A default conflict or an older host without the service must never
            // take the plugin down: record the problem and keep everything else.
            shortcutState.registered = false
            shortcutState.error = String(error?.message ?? error)
            console.warn('[dsh-session-mapper] Alt+M shortcut registration failed:', error)
            return () => {}
          }
        }, 'dsh-session-mapper: Alt+M map shortcut')
        // Reflect the effective, device-formatted keycaps for the acceptance hook.
        const readShortcutRow = () => {
          try {
            const snapshot = scope.shortcuts.catalog?.getSnapshot?.()
            // The catalog observable's snapshot is the row array itself (older builds
            // wrapped it in `{ catalog }`, so accept both shapes).
            const rows = Array.isArray(snapshot) ? snapshot : Array.isArray(snapshot?.catalog) ? snapshot.catalog : []
            const row = rows.find((candidate) => candidate?.id === shortcutState.id)
            if (row !== undefined) shortcutState.keys = row.keys ?? null
          } catch {
            /* diagnostics only */
          }
        }
        try {
          readShortcutRow()
          if (typeof scope.shortcuts.catalog?.subscribe === 'function') {
            const off = scope.shortcuts.catalog.subscribe(readShortcutRow)
            scope.effect(() => off, 'dsh-session-mapper: shortcut catalog')
          }
        } catch (error) {
          console.warn('[dsh-session-mapper] shortcut catalog probe failed:', error)
        }
      }
      if (typeof ctx.inject === 'function') {
        ctx.inject(['shortcuts'], (scope) => {
          registerMapShortcut(scope)
        })
      }
      // ---- `@` mention menu: 「知识」 category (docs/usage.md#mention-knowledge-in-chat) --
      // Optional service, same degradation style as `shortcuts`: when `inputTriggers` is
      // absent (older host) or registration throws (duplicate from a stale instance),
      // only this category is missing — everything else stays functional.
      const knowledgeSource = createKnowledgeReferenceSource(ctx, deps, t)
      deps.knowledgeSource = knowledgeSource
      if (typeof ctx.inject === 'function') {
        ctx.inject(['inputTriggers'], (scope) => {
          scope.effect(() => {
            try {
              const service = scope.inputTriggers ?? (typeof scope.get === 'function' ? scope.get('inputTriggers') : undefined)
              const dispose = service.registerSource(knowledgeSource.source)
              knowledgeSource.state.registered = true
              knowledgeSource.state.error = null
              return () => {
                knowledgeSource.state.registered = false
                dispose()
              }
            } catch (error) {
              knowledgeSource.state.registered = false
              knowledgeSource.state.error = String(error?.message ?? error)
              console.warn('[dsh-session-mapper] @ knowledge source registration failed:', error)
              return () => {}
            }
          }, 'dsh-session-mapper: @ knowledge source')
        })
      }
      // ---- UX v2: right-click a native chat `.md` link → adopt as session knowledge.
      // Capture phase + removed on dispose (spec §5); non-Markdown right-clicks untouched.
      const nativeLinkAdoption = createNativeLinkAdoption(ctx, deps)
      ctx.effect(() => nativeLinkAdoption.start(), 'dsh-session-mapper: native md link adoption')
      ctx.effect(() => {
        readTracker.start()
        unreadSync.start()
        return () => {
          readTracker.dispose()
          unreadSync.dispose()
          unreadStore.dispose()
        }
      }, 'dsh-session-mapper: unread tracking')

      // ---- console error collector (acceptance harness)
      const consoleErrors = []
      const originalConsoleError = console.error
      let consolePatched = false
      ctx.effect(() => {
        if (!consolePatched) {
          consolePatched = true
          console.error = (...args) => {
            try {
              consoleErrors.push({ ts: Date.now(), text: args.map((arg) => (arg instanceof Error ? `${arg.message}` : String(arg))).join(' ') })
              if (consoleErrors.length > 200) consoleErrors.shift()
            } catch {
              /* ignore */
            }
            originalConsoleError(...args)
          }
        }
        const onError = (event) => {
          consoleErrors.push({ ts: Date.now(), text: `window.onerror: ${event?.message ?? ''}` })
        }
        const onUnhandled = (event) => {
          const reason = event?.reason
          consoleErrors.push({ ts: Date.now(), text: `unhandledrejection: ${reason?.message ?? String(reason ?? '')}` })
        }
        window.addEventListener('error', onError)
        window.addEventListener('unhandledrejection', onUnhandled)
        return () => {
          window.removeEventListener('error', onError)
          window.removeEventListener('unhandledrejection', onUnhandled)
          if (consolePatched) {
            console.error = originalConsoleError
            consolePatched = false
          }
        }
      }, 'dsh-session-mapper: error collector')

      // ---- sidebar.workspaces tree (tree mode ⇄ native)
      //
      // P1-6: there is exactly ONE registration path. Every mode switch disposes the
      // previous `slots.inject` subscription (which owns the registered entry) and
      // installs a fresh one; the inject callback registers the tree only when the
      // preferred mode is 'tree' and returns a noop disposer otherwise. This keeps
      // the entry owned by the inject effect, so a slot re-declaration (HMR / plugin
      // reload) can never collide with a second registration on the single slot.
      let treeDispose = null
      let treeInjectDispose = null
      const makeTreeEntry = () =>
        ctx.slots.register(
          {
            name: 'sidebar.workspaces',
            priority: -100,
            locale: NS,
            inject: () => ({}),
          },
          makeSidebarTree(deps),
        )
      function applyTreeMode() {
        if (treeInjectDispose) {
          try {
            treeInjectDispose()
          } catch (error) {
            console.warn('[dsh-session-mapper] dispose tree inject failed:', error)
          }
          treeInjectDispose = null
        }
        treeDispose = null
        treeInjectDispose = ctx.slots.inject('sidebar.workspaces', () => {
          if (prefsStore.getSnapshot().sidebarMode === 'native') return () => {}
          const dispose = makeTreeEntry()
          treeDispose = dispose
          return dispose
        })
      }
      const treeController = {
        setMode(mode) {
          const wanted = mode === 'native' ? 'native' : 'tree'
          prefsStore.set({ sidebarMode: wanted })
          applyTreeMode()
        },
        isTree() {
          return prefsStore.getSnapshot().sidebarMode !== 'native'
        },
      }
      deps.treeController = treeController
      applyTreeMode()

      // ---- persistent sidebar-mode toggle (sidebar.footer.action)
      // Lives in the shell's sidebar footer, NOT in the native session list, and its
      // inject effect is independent of the tree's: it is registered once in `apply`
      // and never disposed by `applyTreeMode()`, so tree ⇄ native is always a two-way
      // switch. `wide` comes from the shell (wide rail → icon + text; collapsed → icon).
      ctx.slots.inject('sidebar.footer.action', () =>
        ctx.slots.register(
          { name: 'sidebar.footer.action', id: 'session-map.sidebar-mode', order: 50, locale: NS, inject: () => ({}) },
          makeSidebarModeToggle(deps),
        ),
      )

      // ---- sidebar entry row (unread count badge on the icon container)
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          { name: 'sidebar.panellist', id: PANEL_ID, order: 5, label: () => t('panel'), locale: NS },
          makeEntryIcon(deps),
        ),
      )

      // ---- native document preview header action (UX v2 §1.3): "Edit" for knowledge
      // `.md` files. Injected on the public slot so re-declaring the sidebar preview
      // never collides; the component renders nothing for non-knowledge documents.
      ctx.slots.inject('sidebar.right.tab.document.actions', () =>
        ctx.slots.register(
          {
            name: 'sidebar.right.tab.document.actions',
            id: 'dsm-knowledge-edit',
            order: 5,
            locale: NS,
            inject: (sessionId) => ({ sessionId }),
          },
          makeKnowledgeDocAction(deps),
        ),
      )

      // ---- full-screen map (main keyed)
      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: () => ({}) }, makeMapPage(deps)),
      )

      // ---- global dialogs / toasts / context menus (shell.overlay is declared by ui-layout)
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          { name: 'shell.overlay', id: 'session-map.overlays', order: 60, locale: NS, inject: () => ({}) },
          makeDialogHost(deps),
        ),
      )

      // ---- test harness (docs/reference.md: additive-only, never remove keys)
      // ---- test harness (docs/reference.md: frozen functional keys stay; P1-5: no ctx/rpc object leaks)
      const rpcCall = (endpoint, payload, options) => rpc.call(endpoint, payload, options)
      // Narrowed facade: still supports both `__dsm_test.rpc.call(ep, payload)` (the
      // acceptance script) and `__dsm_test.rpc(ep, payload)`; it never exposes the
      // raw `ctx.connection.rpc` or the root ctx.
      const rpcFacade = (endpoint, payload, options) => rpcCall(endpoint, payload, options)
      rpcFacade.call = rpcCall

      const createWorkspace = async (input) => {
        const workspaces = ctx.get('workspaces')
        if (!workspaces?.create) throw new Error('workspaces.create unavailable')
        const request = typeof input === 'string' ? { path: input } : { ...(input ?? {}) }
        const path = normPath(request.path)
        let created
        try {
          created = await workspaces.create(request)
        } catch (error) {
          // idempotent for repeated acceptance runs: reuse an existing workspace
          const existing = workspacesSnapshot(ctx).items.find((item) => normPath(item.path) === path)
          if (existing) return existing
          throw error
        }
        if (created && (created.workspaceId || created.id)) return created
        const matched = workspacesSnapshot(ctx).items.find((item) => normPath(item.path) === path)
        return matched ?? created ?? null
      }
      const openWorkspace = async (workspaceId) => {
        const uiWs = ctx.get('uiWorkspace')
        if (!uiWs?.openWorkspace) throw new Error('uiWorkspace.openWorkspace unavailable')
        return uiWs.openWorkspace(workspaceId)
      }
      const startSession = async (workspaceId) => {
        const uiWs = ctx.get('uiWorkspace')
        if (!uiWs?.startSession) throw new Error('uiWorkspace.startSession unavailable')
        try {
          uiWs.startSession(workspaceId)
        } catch (error) {
          console.warn('[dsh-session-mapper] startSession failed:', error)
        }
        for (let attempt = 0; attempt < 60; attempt += 1) {
          const current = resolveCurrentWorkspace(sessionsSnapshot(ctx), workspacesSnapshot(ctx), ctx).currentId
          if (current) return { ok: true, sessionId: current }
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        return { ok: false, sessionId: undefined }
      }

      const mapApi = {
        ready: () => actions.mapReady(),
        /**
         * Toolbar workspace switcher hook: display `target` (a workspace root path or
         * workspaceId) in the map, or pass `null` to follow the active session's
         * workspace again. The app's current workspace is never changed.
         */
        setWorkspace: (target) => {
          const items = Array.isArray(workspacesSnapshot(ctx).items) ? workspacesSnapshot(ctx).items : []
          let root = null
          if (typeof target === 'string' && target.trim() !== '') {
            const found = items.find(
              (item) => typeof item?.path === 'string' && (normPath(item.path) === normPath(target) || item.workspaceId === target),
            )
            if (!found) return { ok: false, error: 'unknown workspace', target }
            root = found.path
          }
          mapData.setDisplayRoot(root)
          return { ok: true, root: mapData.getSnapshot().displayRoot ?? null }
        },
        /** Current map display workspace + the switcher's option list. */
        displayedWorkspace: () => {
          const active = resolveCurrentWorkspace(sessionsSnapshot(ctx), workspacesSnapshot(ctx), ctx)
          const display = mapData.displayedWorkspaceNow()
          const activePath = active.item?.path
          const onActiveWorkspace =
            Boolean(display.item?.path && activePath) && normPath(display.item.path) === normPath(activePath)
          const items = Array.isArray(workspacesSnapshot(ctx).items) ? workspacesSnapshot(ctx).items : []
          return {
            root: display.item?.path ?? null,
            title: display.item?.title ?? null,
            workspaceId: display.item?.workspaceId ?? null,
            pinned: Boolean(display.item?.path) && !onActiveWorkspace,
            activeRoot: activePath ?? null,
            activeTitle: active.item?.title ?? null,
            displayRoot: mapData.getSnapshot().displayRoot ?? null,
            options: items
              .filter((item) => item && typeof item.path === 'string')
              .map((item) => ({
                workspaceId: item.workspaceId,
                path: item.path,
                title: item.title,
                active: Boolean(activePath) && normPath(item.path) === normPath(activePath),
              })),
          }
        },
        /** Harness equivalent of the 「回到当前工作区」 button. */
        followActiveWorkspace: () => {
          mapData.setDisplayRoot(null)
          return { ok: true, root: mapData.getSnapshot().displayRoot ?? null }
        },
        /** Harness hook: force one `map.delta` poll (also applies `titleUpdates`). */
        pollDelta: () => mapData.pollDelta(),
        manualParents: () => ({ ...(mapData.getSnapshot().layout?.parents ?? {}) }),
        /** Harness hook: the knowledge list currently held by the map store. */
        knowledge: () => (mapData.getSnapshot().knowledge ?? []).map((doc) => ({ ...doc })),
        /** Harness hook: patch one knowledge entry (title/path) as `afterKnowledgeSaved` does. */
        patchKnowledgeDoc: (patch) => ({ ok: mapData.patchKnowledgeDoc(patch) }),
        /**
         * World position of a node key (`section:<id>` / `knowledge:<id>` / `root`), or
         * `null`. Prefers the layout the mounted map computed (`layout.positions`, which
         * includes auto-placed nodes) and falls back to the persisted `layout.nodes`
         * coordinates so the hook also works while the panel is closed.
         */
        nodePosition: (key) => {
          if (typeof key !== 'string' || key === '') return null
          const live = deps.livePositions?.current ?? {}
          const position = live[key] ?? mapData.getSnapshot().layout?.nodes?.[key]
          if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return null
          return { x: position.x, y: position.y }
        },
        setManualParent: (childKey, parentKey) => ({ ok: mapData.setManualParent(childKey, parentKey ?? null) }),
        /** Recorded fork lineage (`childSessionId -> parentSessionId`), for harness assertions. */
        forkParents: () => ({ ...(mapData.getSnapshot().layout?.forkParents ?? {}) }),
        recordForkParent: (childSessionId, parentSessionId, workspaceRoot) => ({
          ok: mapData.recordForkParent(childSessionId, parentSessionId, workspaceRoot),
        }),
        forgetForkParent: (childSessionId) => ({ ok: mapData.forgetForkParent(childSessionId) }),
        nodeCount: () => actions.mapSummary().nodes.length,
        edgeCount: () => actions.mapSummary().edges.length,
        openKnowledge: (id) => actions.openKnowledge(id),
        hostOverride: (value) => {
          mapData.setOverride(value ?? null)
          return true
        },
        view: () => actions.mapViewInfo(),
        summary: () => {
          const graph = actions.mapSummary()
          return { nodes: graph.nodes.length, edges: graph.edges.length, knowledge: mapData.getSnapshot().knowledge.length }
        },
        /** Pure-model scale check (no DOM): used by the acceptance harness for the 2000-node red line. */
        benchmark: (options = {}) => {
          const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
          const nodeCount = Math.max(1, Math.min(5000, Number(options.nodes) || 2000))
          const rows = []
          for (let index = 0; index < nodeCount; index += 1) {
            rows.push({
              id: `perf-${index}`,
              displayTitle: `会话 ${index}`,
              running: index % 7 === 0,
              blank: false,
              retainedBy: {},
              updatedAt: 1000 + index,
              cwd: 'D:\\perf\\ws',
              ...(index === 0 ? {} : { parentId: `perf-${Math.floor((index - 1) / 3)}` }),
            })
          }
          const knowledge = []
          for (let index = 0; index < Math.floor(nodeCount / 10); index += 1) {
            knowledge.push({
              id: `kn-perf-${index}`,
              title: `知识 ${index}`,
              path: `session-map-knowledge/k${index}.md`,
              createdAt: index,
              updatedAt: index,
              source: index % 5 === 0 ? null : { kind: 'session', id: `perf-${index * 3}`, title: `会话 ${index * 3}` },
            })
          }
          const references = []
          for (let index = 0; index < Math.floor(nodeCount / 4); index += 1) {
            references.push({ fromSessionId: `perf-${index}`, toKind: 'session', toId: `perf-${(index * 7) % nodeCount}`, firstSeenAt: index })
          }
          const started = now()
          const graph = buildGraph({
            sessions: rows,
            workspace: { path: 'D:\\perf\\ws', sessionIds: rows.map((row) => row.id) },
            knowledge,
            references,
            options: { showSubagents: false, showArchived: true },
          })
          const graphMs = now() - started
          const layoutStarted = now()
          const layout = computeLayout(graph, {})
          const layoutMs = now() - layoutStarted
          return {
            nodes: graph.nodes.length,
            edges: graph.edges.length,
            positions: Object.keys(layout.positions).length,
            graphMs: Math.round(graphMs * 10) / 10,
            layoutMs: Math.round(layoutMs * 10) / 10,
            totalMs: Math.round((graphMs + layoutMs) * 10) / 10,
          }
        },
      }
      const sidebarApi = {
        treeText: () => {
          try {
            const tree = document.querySelector('[data-dsm-tree]')
            return tree ? tree.innerText ?? '' : ''
          } catch {
            return ''
          }
        },
        toggle: (mode) => {
          actions.setSidebarMode(mode)
          return document.querySelectorAll('[data-dsm-tree]').length > 0
        },
        /** Effective sidebar mode, read from the persisted pref ('tree' | 'native'). */
        mode: () => (prefsStore.getSnapshot().sidebarMode === 'native' ? 'native' : 'tree'),
        /** Flip tree ⇄ native through the same action as the footer toggle; returns the new mode. */
        toggleMode: () => actions.setSidebarMode(prefsStore.getSnapshot().sidebarMode === 'native' ? 'tree' : 'native'),
      }
      const uiApi = {
        prefs: () => prefsStore.getSnapshot(),
        setPrefs: (patch) => {
          prefsStore.set(patch ?? {})
          return prefsStore.getSnapshot()
        },
        openSettings: () => actions.openSettings(),
        openMap: () => actions.openMap(),
        backToChat: () => actions.backToChat(),
        openGenerateForSession: (id) => actions.openGenerateForSession(id),
        openKnowledge: (id) => actions.openKnowledge(id),
        fork: (id) => actions.forkWithValidation(id),
        autoLayout: () => actions.autoLayout(),
        refresh: (options) => actions.refresh(options),
        dialogs: () => ui.store.getSnapshot().dialogs.map((dialog) => ({ type: dialog.type, title: dialog.props?.title })),
        /**
         * Current context menu (if any): `{kind, items:[{id,label,separator,menuAction}]}`.
         * Used by the acceptance harness to assert the canvas 「增加已有知识」 item (kind
         * `'canvas'`, exactly one item) and the native md-link "adopt" entry.
         */
        menu: () => {
          const menu = ui.store.getSnapshot().menu
          if (!menu) return null
          return {
            kind: menu.kind ?? 'menu',
            items: (Array.isArray(menu.items) ? menu.items : []).map((item) => ({
              id: item.id,
              label: item.label,
              separator: item.separator === true,
              // canvas menu assertions (docs/usage.md#bring-in-existing-markdown) need the
              // stable `data-dsm-menu-action` marker; cards' menus expose it too.
              menuAction: item.menuAction,
            })),
          }
        },
        closeMenu: () => {
          ui.closeMenu()
          return true
        },
        /**
         * Canvas context menu at a screen point (default: canvas centre), through the
         * SAME action as the real `contextmenu` listener (docs §3). With the map open
         * this yields the real right-click anchor; returns `{ok, anchor, items}`.
         */
        openCanvasMenu: (options) => actions.openCanvasMenu(options ?? {}),
        /** Open the 「增加已有知识」 picker directly (menu-item equivalent; anchor optional). */
        openAddExistingKnowledge: (anchor) => actions.openAddExistingKnowledge(anchor ?? null),
        /**
         * Full 「增加已有知识」 pipeline (docs §3/§D): adopt → load → place → toast.
         * `{path, allowExternal?, x?, y?, worldX?, worldY?}` — the anchor defaults to
         * the canvas centre; explicit world coordinates win over the screen point.
         */
        addExistingKnowledge: (options) => {
          const input = options ?? {}
          const controller = deps.mapController?.current
          const rect = controller?.getRect?.() ?? null
          const view = controller?.getView?.() ?? deps.viewInfo?.current ?? { x: 0, y: 0, zoom: 1 }
          const clientX = Number.isFinite(input.x) ? input.x : rect ? rect.left + rect.width / 2 : 0
          const clientY = Number.isFinite(input.y) ? input.y : rect ? rect.top + rect.height / 2 : 0
          const anchor =
            Number.isFinite(input.worldX) && Number.isFinite(input.worldY)
              ? { clientX, clientY, worldX: input.worldX, worldY: input.worldY }
              : canvasAnchorOf({ clientX, clientY, rect: rect ?? {}, view })
          return actions.addExistingKnowledge({ ...input, anchor })
        },
        /** Host `fs.browse` result (roots mode when `path` is omitted). */
        browseFiles: (options) => actions.browseFiles(options ?? {}),
        /** Browsing state of the open 「增加已有知识」 picker (acceptance hook). */
        browseState: () => {
          const state = deps.browseStore.state()
          return {
            open: state.open,
            mode: state.mode,
            path: state.path,
            parent: state.parent,
            entries: state.entries,
            selected: state.selected,
            error: state.error,
          }
        },
        /** Navigate the open picker (`''` = the drive list); returns the resulting state. */
        browseGo: async (path) => {
          const state = await deps.browseStore.go(path ?? '')
          return { ok: state.error === null || state.error === undefined, mode: state.mode, path: state.path }
        },
        closeDialogs: () => {
          const state = ui.store.getSnapshot()
          for (const dialog of state.dialogs) ui.closeDialog(dialog.id)
        },
        /** Current toasts (message + optional action) — harness hook for the undo toast. */
        toasts: () =>
          ui.store.getSnapshot().toasts.map((toast) => ({
            message: toast.message,
            action: toast.action ? { label: toast.action.label, onClick: toast.action.onClick } : null,
          })),
        dismissToasts: () => {
          for (const toast of ui.store.getSnapshot().toasts) ui.dismissToast(toast.id)
        },
        /**
         * Harness hook: Alt+M shortcut registration state. `keys` is the effective
         * device-formatted binding once the host catalog has published it.
         */
        shortcut: () => ({
          id: shortcutState.id,
          registered: shortcutState.registered,
          keys: shortcutState.keys,
          error: shortcutState.error,
        }),
        // ---- `@` mention menu 「知识」 category (docs/usage.md#mention-knowledge-in-chat) --
        /** Registration diagnostics of the `@` knowledge source. */
        hasKnowledgeSource: () => ({ registered: knowledgeSource.state.registered, error: knowledgeSource.state.error }),
        /**
         * Candidates of the 「知识」 category through the SAME pipeline as the source
         * (Host `knowledge.list` + cache + pure projection). `workspaceRoot` defaults
         * to the current session's cwd, then the active workspace.
         * @param {{query?: string, workspaceRoot?: string}} [options]
         * @returns {Promise<Array<object>>}
         */
        knowledgeMentionCandidates: (options = {}) => {
          const input = options ?? {}
          const explicit = typeof input.workspaceRoot === 'string' && input.workspaceRoot !== ''
          const workspaceRoot = explicit ? input.workspaceRoot : knowledgeSource.currentWorkspaceRoot()
          return knowledgeSource.candidatesFor({
            workspaceRoot,
            query: typeof input.query === 'string' ? input.query : '',
          })
        },
        /** `onPick` outcome (`{insert:{...}}` or `undefined`) for one candidate value. */
        knowledgeMentionPick: (value) => knowledgeSource.pick(value),
      }
      window.__dsm_test = {
        version: '0.10.10',
        // P1-5: functional hooks only — no root `ctx` and no raw connection/rpc object.
        rpc: rpcFacade,
        rpcCall,
        ping: () => rpcCall('ping', {}),
        createWorkspace,
        openWorkspace,
        startSession,
        openMap: () => actions.openMap(),
        openSession: (id) => actions.openSession(id),
        currentSessionId: () => resolveCurrentWorkspace(sessionsSnapshot(ctx), workspacesSnapshot(ctx), ctx).currentId,
        sessions: () => Object.values(sessionsSnapshot(ctx).byId ?? {}),
        /** Harness hook: raw per-session run state (idle/running/waiting for answer). */
        sessionStatus: () => {
          const snapshot = sessionStatusSnapshotOf(ctx)
          const out = []
          if (snapshot && typeof snapshot.forEach === 'function') {
            snapshot.forEach((status, id) => {
              if (typeof id !== 'string') return
              const kind = status?.pendingInteraction?.kind
              out.push({
                sessionId: id,
                running: Boolean(status?.running),
                waiting: WAITING_INTERACTION_KINDS.has(kind),
                completionUnread: status?.completionUnread === true,
                kind: typeof kind === 'string' ? kind : null,
              })
            })
          }
          return out
        },
        /**
         * Harness hook: the native status visual a tree row / map card would
         * render for this session — `{state, marker, labelKey}`, or `null` for idle
         * (idle renders no indicator at all).
         */
        statusVisual: (sessionId) => {
          if (typeof sessionId !== 'string' || sessionId === '') throw new Error('statusVisual requires a sessionId')
          const snapshot = sessionStatusSnapshotOf(ctx)
          const status = typeof snapshot.get === 'function' ? snapshot.get(sessionId) : undefined
          const unread = actions.unreadNow()
          const info = statusIndicatorOf(status, { unread: Array.isArray(unread?.ids) && unread.ids.includes(sessionId) })
          return info ? { state: info.state, marker: info.marker, labelKey: info.labelKey } : null
        },
        workspaces: () => workspacesSnapshot(ctx),
        /**
         * Harness hook (2026-11-29): the map-card text badge this session renders next
         * to 「当前」 — `'waiting'|'running'|'unread'|null`, same pure helper as the card.
         */
        mapCardBadge: (sessionId) => {
          if (typeof sessionId !== 'string' || sessionId === '') throw new Error('mapCardBadge requires a sessionId')
          const snapshot = sessionStatusSnapshotOf(ctx)
          const status = typeof snapshot.get === 'function' ? snapshot.get(sessionId) : undefined
          const unread = actions.unreadNow()
          return mapCardStateBadge(status, Array.isArray(unread?.ids) && unread.ids.includes(sessionId))
        },
        treeMode: () => treeController.isTree(),
        setSidebarMode: (mode) => actions.setSidebarMode(mode),
        // ---- unread hooks (docs/reference.md; acceptance drives these) --
        /** `{ids, count, byId, manualIds}`; auto `byId[id] = {lastTurnEndAt, lastTurnEndReason, readAt}`. */
        unread: () => {
          const snapshot = actions.unreadNow()
          return {
            ids: [...snapshot.ids],
            count: snapshot.count,
            byId: Object.fromEntries(Object.entries(snapshot.byId ?? {}).map(([id, entry]) => [id, { ...entry }])),
            manualIds: [...(snapshot.manualIds ?? [])],
          }
        },
        /** Mark one session read (optimistic + debounced `map.markRead{clearManual:true}`). */
        markRead: (sessionId) => {
          if (typeof sessionId !== 'string' || sessionId === '') throw new Error('markRead requires a sessionId')
          readTracker.requestMarkRead(sessionId, Date.now(), { clearManual: true })
          return { ok: true, sessionId }
        },
        /** Explicit 「标为未读」 (§8A.3): optimistic green dot + debounced `map.markUnread`. */
        markUnread: (sessionId) => {
          if (typeof sessionId !== 'string' || sessionId === '') throw new Error('markUnread requires a sessionId')
          const ok = readTracker.requestMarkUnread(sessionId)
          return { ok, sessionId }
        },
        /** Effective manual-unread map `{sessionId: markedAt}` (Host mirror + optimistic). */
        manualUnread: () => ({ ...mapData.manualUnreadNow() }),
        /** 「全部已读」 via the same action as the toolbar button. */
        markAllRead: () => ({ ok: actions.markAllRead() }),
        /** Host `activity` map (`{sessionId:{lastTurnEndAt,lastTurnEndSeq,lastTurnEndReason}}`). */
        activity: () => {
          const activity = mapData.getSnapshot().activity ?? {}
          return Object.fromEntries(Object.entries(activity).map(([id, entry]) => [id, { ...entry }]))
        },
        /** Host reads merged with the page-local optimistic reads. */
        reads: () => ({ ...mapData.effectiveReads() }),
        // ---- knowledge UX v2 hooks (docs/usage.md#knowledge) --------------
        /** In-flight generation placeholders: `[{draftId,key,title,sourceSessionId,state}]`. */
        pendingKnowledge: () =>
          deps.pendingStore.list().map((entry) => ({
            draftId: entry.draftId,
            key: pendingKnowledgeKey(entry.draftId),
            title: entry.title || t('pendingKnowledgeTitle'),
            sourceSessionId: entry.sourceSessionId,
            state: entry.state ?? 'generating',
          })),
        /** Knowledge unread snapshot `{ids,count,byId}` (localStorage-backed). */
        knowledgeUnread: () => {
          const snapshot = knowledgeUnreadStore.getSnapshot()
          return {
            ids: [...(snapshot.ids ?? [])],
            count: snapshot.count ?? 0,
            byId: Object.fromEntries(Object.entries(snapshot.byId ?? {})),
          }
        },
        /** Open knowledge through the native preview action (acceptance hook). */
        openKnowledge: (id) => actions.openKnowledge(id),
        /** `knowledge.adopt` for a workspace md path (+ optional session id). */
        adoptKnowledge: (input) => actions.adoptKnowledge(input),
        /** Same pipeline as "open dialog → fill → confirm"; returns the draftId at once. */
        generateFromDialog: (options) => actions.generateFromDialog(options),
        /** Open the plugin editor for an entry id / node (card-menu equivalent). */
        editKnowledge: (nodeOrId) => {
          const node =
            typeof nodeOrId === 'string'
              ? mapData.getSnapshot().knowledge.find((doc) => doc?.id === nodeOrId) ?? { id: nodeOrId, kind: 'knowledge' }
              : nodeOrId
          return actions.editKnowledge(node)
        },
        markKnowledgeUnread: (id) => ({ ok: knowledgeUnreadStore.mark(id, Date.now()) }),
        clearKnowledgeUnread: (id) => ({ ok: knowledgeUnreadStore.clear(id) }),
        map: mapApi,
        fork: async (sessionId) => {
      // Acceptance surface: the harness fork helper never opens the child (assertions stay
          // stable); it still runs the full default-title flow and reports both values.
          const result = await actions.doFork(sessionId, { open: false, throwOnError: true })
          return { childId: result.childId, defaultTitle: result.defaultTitle }
        },
        /**
         * Harness hook (docs/usage.md#fork-titles-and-lineage): await the background default-title
         * work started by the last **UI** fork (the map `＋` / tree menu path). The UI
         * path returns as soon as the child is opened; tests and acceptance use this to
         * observe the title without racing it.
         * @returns {Promise<unknown>} settles when the pending title work does
         */
        settleTitles: () => actions.settleTitles(),
        /** Harness hook: native rename (same path as the tree rename action / Host titler). */
        renameSession: async (sessionId, title) => {
          const trimmed = String(title ?? '').trim()
          if (typeof sessionId !== 'string' || sessionId === '' || trimmed === '') {
            throw new Error('renameSession requires a sessionId and a non-empty title')
          }
          await renameSessionTitle(ctx, sessionId, trimmed)
          return { ok: true, sessionId, title: trimmed }
        },
        generateKnowledge: (options) => actions.testGenerateKnowledge(options),
        saveKnowledge: (options) => actions.testSaveKnowledge(options),
        sidebar: sidebarApi,
        ui: uiApi,
        consoleErrors,
        sync: () => {
          /* compatibility no-op used by older probes */
        },
      }
      // P1-5: clean the global debug surface when the plugin is disposed / HMR-reloaded.
      // Identity checks keep a newer instance's handles alive if it applied first.
      const testHandle = window.__dsm_test
      const modelHandle = window.__dsm_model
      ctx.effect(() => () => {
        if (window.__dsm_test === testHandle) delete window.__dsm_test
        if (modelHandle !== undefined && window.__dsm_model === modelHandle) delete window.__dsm_model
        try {
          ui.dispose()
        } catch (error) {
          console.warn('[dsh-session-mapper] ui dispose failed:', error)
        }
        try {
          void mapData.flushSave()
        } catch (error) {
          console.warn('[dsh-session-mapper] final layout flush failed:', error)
        }
        try {
          knowledgeUnreadStore.dispose()
        } catch (error) {
          console.warn('[dsh-session-mapper] knowledge unread dispose failed:', error)
        }
        try {
          pendingStore.clear()
        } catch (error) {
          console.warn('[dsh-session-mapper] pending knowledge dispose failed:', error)
        }
      }, 'dsh-session-mapper: globals cleanup')
      console.info('[dsh-session-mapper] client ready')
    }

    // Pure model helpers for Node unit tests and debugging.
    window.__dsm_model = {
      version: '0.10.10',
      buildGraph,
      filterGraph,
      tidyLayout,
      computeLayout,
      // v0.7 workspace switcher: display-workspace resolution (toolbar pin/follow)
      resolveDisplayWorkspace,
      computeDepths,
      boundsOfPositions,
      fitViewport,
      worldRectOf,
      isRectVisible,
      sessionMention,
      knowledgeMention,
      parseMentions,
      // `@` mention menu 「知识」 category (additive; docs/usage.md#mention-knowledge-in-chat)
      formatKnowledgeMention,
      filterKnowledgeEntries,
      knowledgeMentionCandidates,
      parseKnowledgeMentionCandidate,
      formatKnowledgeAge,
      encodeSessionReferenceUri,
      decodeSessionReferenceUri,
      relativeKnowledgePath,
      toBase64Url,
      fromBase64Url,
      normalizePath: normPath,
      titleOf,
      utf8ByteLength,
      truncateUtf8,
      formatChildTitleTime,
      normalizeChildTitleTemplate,
      buildChildDefaultTitle,
      nodeMatchesQuery,
      computeSidebarTreeLayers,
      waitingSessionIdSet,
      sessionStateOf,
      // v0.2.1 native status indicator model (; additive)
      sessionStatusVisual,
      sessionStatusLabelKey,
      statusIndicatorOf,
      statusVisuals: SESSION_STATUS_VISUALS,
      // map card text badges (当前 / 待回答 / 运行中 / 待阅读, 2026-11-29; additive)
      mapCardStateBadge,
      mapBadgeMeta: MAP_BADGE_META,
      // v0.6 overview LOD session status (; additive)
      overviewSessionVisual,
      sessionActivityTime,
      overviewRadiusOf,
      overviewLabelCandidates,
      computeOverviewFrame,
      overviewEdgeSegment,
      // v0.2 unread model (additive; used by unit tests / diagnostics)
      computeUnreadSessions,
      mergeReads,
      pruneOptimisticReads,
      // v0.9 manual unread model (§8A; additive)
      mergeManualUnread,
      pruneOptimisticManualUnread,
      pruneOptimisticManualClears,
      unreadEntryAt,
      unreadBadgeLabel,
      readTimestampOf,
      // v0.7 knowledge UX v2 model (additive; docs/usage.md#knowledge)
      pendingKnowledgeKey,
      isPendingKnowledgeId,
      pendingKnowledgeNode,
      pendingKnowledgeSourceKey,
      knowledgeCardState,
      normalizeKnowledgeLinks,
      knowledgeUnreadStorageKey,
      normalizeKnowledgeUnread,
      knowledgeUnreadEntries,
      setKnowledgeUnread,
      clearKnowledgeUnread,
      readKnowledgeUnreadStorage,
      writeKnowledgeUnreadStorage,
      isMarkdownPath,
      encodeNativeResourcePath,
      nativeFileResourceAddress,
      decodeResourcePath,
      resolveResourceUri,
      resolveNativeFileLink,
      isUnderKnowledgeDir,
      toWorkspaceAbsolutePath,
      resolveKnowledgeResourceSession,
      knowledgeDocPathFromProps,
      // canvas right-click 「增加已有知识」 (additive; docs/usage.md#bring-in-existing-markdown)
      isAbsoluteFilePath,
      isExternalKnowledgePath,
      canvasAnchorOf,
      knowledgePlacementOf,
      isCardAttachable,
      nearestNodeKey,
      knowledgeAutoParent,
      knowledgeCardLabels,
      promoteZoomAtAnchor,
      canvasMenuItems,
      // explorer-style picker (additive; docs v2 §1/§3) — paths, listing + size helpers
      browseCrumbs,
      parentBrowsePath,
      joinBrowsePath,
      isMarkdownName,
      normalizeBrowsePayload,
      sortBrowseEntries,
      formatBrowseSize,
      defaultKnowledgeInstructions: { zh: DEFAULT_GENERATE_INSTRUCTIONS_ZH, en: DEFAULT_GENERATE_INSTRUCTIONS_EN },
      renderKnowledgeStateIndicator,
      constants: {
        CARD_W,
        CARD_H,
        GAP_X,
        GAP_Y,
        ROOT_KEY,
        MIN_ZOOM,
        MAX_ZOOM,
        OVERVIEW_ZOOM,
        MAX_CARDS,
        SIDEBAR_LAYER_LIMIT,
        CHILD_TITLE_BYTE_LIMIT,
        DEFAULT_CHILD_TITLE_TEMPLATE,
        OVERVIEW_DOT_RADIUS,
        OVERVIEW_ROOT_RADIUS,
        OVERVIEW_SESSION_STATE_RADIUS,
        OVERVIEW_LABEL_GAP,
        OVERVIEW_LABEL_TEXT_HEIGHT,
        MAX_OVERVIEW_LABELS,
        READ_DEBOUNCE_MS,
        READ_RETRY_MS,
        UNREAD_SYNC_INTERVAL_MS,
        PENDING_KNOWLEDGE_PREFIX,
        LS_KNOWLEDGE_UNREAD_PREFIX,
        DEFAULT_KNOWLEDGE_DIR,
        NATIVE_RESOURCE_SESSION_PREFIX,
        LS_KNOWLEDGE_BROWSE_DIR,
        KNOWLEDGE_MENTION_LIMIT,
        KNOWLEDGE_LIST_CACHE_MS,
      },
    }

    return {
      // Cordis 0.3 inject is a plain list of required services (a map entry per name;
      // there is no optional flag in this build). `uiSession.sessionStatus` is therefore
      // NOT required here — a composition without the ui-session-status row would
      // otherwise never activate the plugin. It is read through `ctx.get()`, which
      // resolves a service without an inject requirement (see `sessionStatusStore`).
      // `sidebarRight` is required for the native knowledge preview
      // (docs/usage.md#knowledge).
      inject: ['slots', 'sessions', 'workspaces', 'layout', 'locale', 'connection', 'uiWorkspace', 'uiSession', 'sidebarRight'],
      apply,
    }
  },
})
