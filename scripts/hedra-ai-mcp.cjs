#!/usr/bin/env node
/**
 * Hedra 群控 · AI 工具桥（MCP stdio 服务）
 * 把软件里的「AI 操作接口」包装成 AI 可以直接调用的工具。
 *
 * 用法（mcp_config.json）：
 *   "hedra": { "command": "node", "args": ["<本文件路径>"],
 *              "env": { "HEDRA_USERDATA": "<软件 userData 目录>" } }
 * 口令和端口从 <HEDRA_USERDATA>/ai-api.json 读取（软件首次启动时自动生成）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const USERDATA =
  process.env.HEDRA_USERDATA ||
  path.join(os.homedir(), 'Library', 'Application Support', 'electron-playwright-auto-login-to-hedrax12');

function loadCfg() {
  const p = path.join(USERDATA, 'ai-api.json');
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function callApi(name, body) {
  return new Promise((resolve, reject) => {
    let cfg;
    try {
      cfg = loadCfg();
    } catch (e) {
      reject(new Error('读不到 ai-api.json，请确认 Hedra 软件已启动过：' + e.message));
      return;
    }
    const data = Buffer.from(JSON.stringify(body || {}));
    const req = http.request(
      {
        host: '127.0.0.1',
        port: cfg.port,
        path: '/api/' + name,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': data.length,
          Authorization: 'Bearer ' + cfg.token,
        },
        timeout: 90000,
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(raw));
          } catch {
            reject(new Error('接口返回无法解析：' + raw.slice(0, 200)));
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', (e) => reject(new Error('连不上 Hedra 软件（软件没开？）：' + e.message)));
    req.end(data);
  });
}

const EMP_DESC =
  '要查的账号，可写多个，用逗号分隔。支持：工号范围「001-050」「1~50」、单个工号「员工012」或「12」、邮箱、acc:编号。不填表示全部。';

const TOOLS = [
  {
    name: 'hedra_overview',
    description: '群控总览：账号总数、在线数、在干活的数量、等审核的账号、还没准备好的账号、有问题（断开/连接错误/额度用完）的账号、当前群发进度。',
    inputSchema: { type: 'object', properties: {} },
    api: 'overview',
  },
  {
    name: 'hedra_list_workers',
    description:
      '按条件列出员工账号及其状态（在线、Muse 状态、是否在干活、是否等审核、最近一次任务结果、最近一条回复摘要）。',
    inputSchema: {
      type: 'object',
      properties: {
        employees: { type: 'string', description: EMP_DESC },
        group: { type: 'string', description: '分组名（包含即可）' },
        online: { type: 'boolean', description: '只看在线(true)或只看离线(false)' },
        status: {
          type: 'string',
          description: '按状态筛选：ready（空闲可用）/ working（在干活）/ approval（等审核）/ not_ready（预热/连接中）/ problem（断开/错误/额度用完），或直接写状态文字',
        },
        limit: { type: 'number', description: '最多返回多少个，默认 200' },
      },
    },
    api: 'workers',
  },
  {
    name: 'hedra_get_chat',
    description: '查看某个（最多 5 个）账号最近的对话内容，包括 Muse 的回复和里面的链接。',
    inputSchema: {
      type: 'object',
      properties: {
        employee: { type: 'string', description: '工号 / 邮箱 / acc:编号，例如「员工012」' },
        last: { type: 'number', description: '最近多少条消息，默认 10，最多 50' },
      },
      required: ['employee'],
    },
    api: 'chat',
  },
  {
    name: 'hedra_list_tasks',
    description: '最近的批量任务（滑窗群发、同步群发、重发、定时任务等）及每次的成功/未响应/失败数量。',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: '最近多少次，默认 10' } },
    },
    api: 'tasks',
  },
  {
    name: 'hedra_get_task',
    description: '某次批量任务的明细：每个账号的结果和原因。不填 runId 则看最近一次。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '任务编号（hedra_list_tasks 里的 runId）' },
        bucket: { type: 'string', description: '只看某类：ok（成功）/ warn（未响应）/ err（失败）/ wait（未开始）' },
      },
    },
    api: 'task',
  },
  {
    name: 'hedra_prepare_send',
    description:
      '发消息第一步（只预览，不会发送）：支持文字与本地图片（imagePaths）。解析要发给哪些账号、在线/未打开各多少、有没有可能发不出去的，并返回确认口令。拿到结果后必须把名单和消息内容完整告诉用户，等用户明确同意后才能调用 hedra_confirm_send。',
    inputSchema: {
      type: 'object',
      properties: {
        employees: { type: 'string', description: EMP_DESC },
        group: { type: 'string', description: '分组名（包含即可），可与 employees 同时使用' },
        text: { type: 'string', description: '要发送的消息内容（若带图片可为空）' },
        imagePaths: {
          type: 'array',
          items: { type: 'string' },
          description: '本地图片文件路径列表（可选，如 ["/path/to/1.png"]）',
        },
        onlyOnline: { type: 'boolean', description: '只发给当前在线的账号（默认 false：没开的会自动打开再发）' },
        config: {
          type: 'object',
          description:
            '本次群发覆盖参数（可选，也会保存为群发配置）：concurrency(并发数1~20)、pipelineSend(false=严格好一个关一个不超数)、maxOpenWindows(流水线总上限)、keepAlreadyOpenWindows(false=原本已开的窗口发完也关掉)、keepFailedOpenAfterFinalRetry(false=失败也关窗)、noWaitReply(true=发完就走)',
        },
      },
    },
    api: 'prepare_send',
  },
  {
    name: 'hedra_confirm_send',
    description:
      '发消息第二步：用户已经明确同意后，凭 hedra_prepare_send 返回的确认口令正式发送。没有用户同意绝对不要调用。发出后返回任务编号 runId，可用 hedra_get_task 查看结果。',
    inputSchema: {
      type: 'object',
      properties: { confirmToken: { type: 'string', description: 'hedra_prepare_send 返回的 confirmToken' } },
      required: ['confirmToken'],
    },
    api: 'confirm_send',
  },
  {
    name: 'hedra_stop_send',
    description: '停止当前正在进行的群发（已发出的不会撤回，排队中的不再发送）。',
    inputSchema: { type: 'object', properties: {} },
    api: 'stop_send',
  },
  {
    name: 'hedra_list_approvals',
    description: '列出正在等审核（需要点允许）的账号，以及每个审核请求的具体内容。',
    inputSchema: {
      type: 'object',
      properties: {
        employees: { type: 'string', description: EMP_DESC },
        group: { type: 'string', description: '分组名（包含即可）' },
      },
    },
    api: 'approvals',
  },
  {
    name: 'hedra_respond_approval',
    description:
      '处理审核请求：对指定账号点「允许」(allow) 或「拒绝」(reject)。用户已授权 AI 自行处理审核，但处理后要在回复里说明点了哪些账号、请求内容是什么。',
    inputSchema: {
      type: 'object',
      properties: {
        employees: { type: 'string', description: EMP_DESC },
        decision: { type: 'string', enum: ['allow', 'reject'], description: 'allow 允许 / reject 拒绝，默认 allow' },
      },
      required: ['employees'],
    },
    api: 'respond_approval',
  },
  {
    name: 'hedra_get_replies',
    description:
      '汇总回复：找出每个账号对某条消息的回复（谁回了、回了什么、带了哪些链接，谁没回，谁没打开看不到）。不填 text 则默认最近一次群发的内容和名单。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '当初发的那条消息内容（可只写前面一部分，需与原文开头一致）' },
        runId: { type: 'string', description: '或者指定某次任务编号，用那次的内容和名单' },
        employees: { type: 'string', description: EMP_DESC },
        group: { type: 'string', description: '分组名（包含即可）' },
      },
    },
    api: 'replies',
  },
  {
    name: 'hedra_prepare_resend',
    description:
      '重发第一步（只预览）：某次任务里没发出去（默认 err 失败类）的账号，用原内容重发。返回名单和确认口令；用户同意后用 hedra_confirm_send 确认。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '任务编号，不填为最近一次' },
        bucket: { type: 'string', description: '重发哪类：err（失败，默认）/ warn（未响应，谨慎，可能重复）' },
        employees: { type: 'string', description: '只重发其中这些账号（可选）' },
      },
    },
    api: 'prepare_resend',
  },
  {
    name: 'hedra_open_accounts',
    description: '打开指定账号的浏览器窗口（只打开当前没在线的；后台进行，完成后自动巡一遍确保连上）。返回 jobId，用 hedra_job 查看结果。',
    inputSchema: {
      type: 'object',
      properties: {
        employees: { type: 'string', description: EMP_DESC },
        group: { type: 'string', description: '分组名（包含即可）' },
      },
    },
    api: 'open_accounts',
  },
  {
    name: 'hedra_close_accounts',
    description: '关闭指定账号的浏览器窗口以释放内存（正在执行群发/值班等任务的窗口会自动保护不关）。返回 jobId。',
    inputSchema: {
      type: 'object',
      properties: {
        employees: { type: 'string', description: EMP_DESC },
        group: { type: 'string', description: '分组名（包含即可）' },
      },
    },
    api: 'close_accounts',
  },
  {
    name: 'hedra_patrol',
    description: '巡一遍：让已打开但还没连上 / 还在预热连接中的标签页连上。返回 jobId。',
    inputSchema: {
      type: 'object',
      properties: {
        employees: { type: 'string', description: EMP_DESC },
        group: { type: 'string', description: '分组名（包含即可）' },
      },
    },
    api: 'patrol',
  },
  {
    name: 'hedra_recheck',
    description: '复查某次任务里 🟡 未响应的账号：Muse 已开始的改成成功，找不到消息的改成失败（只能查开着的窗口）。',
    inputSchema: {
      type: 'object',
      properties: { runId: { type: 'string', description: '任务编号，不填为最近一次' } },
    },
    api: 'recheck',
  },
  {
    name: 'hedra_job',
    description: '查看后台任务（打开账号、关闭账号、巡一遍）的进度和结果。',
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string' } },
      required: ['jobId'],
    },
    api: 'job',
  },
  {
    name: 'hedra_page_action',
    description:
      '在指定在线账号的 Muse 页面里执行一段脚本（查看当前没做成专门工具的信息，如额外使用额度、连接器是否已连、邀请码等）。内置防风控：只跑在线账号、逐个串行执行、账号间至少间隔 500ms（默认 800ms）、单次最多 50 个、遇到「请求次数过多」限流提示自动停止。注意：不要用它修改账号设置、删除数据或退出登录，除非用户明确同意。',
    inputSchema: {
      type: 'object',
      properties: {
        employees: { type: 'string', description: EMP_DESC },
        group: { type: 'string', description: '分组名（包含即可）' },
        code: { type: 'string', description: '要在页面上下文中执行的 JS 表达式（可返回 Promise，结果需可 JSON 序列化）' },
        limit: { type: 'number', description: '单次最多执行多少个账号，默认 20，上限 50' },
        delayMs: { type: 'number', description: '每两个账号之间的间隔毫秒数，默认 800（最小 500）' },
        timeoutMs: { type: 'number', description: '单个账号执行超时毫秒数，默认 15000' },
      },
      required: ['code'],
    },
    api: 'page_action',
  },
  {
    name: 'hedra_check_quota',
    description:
      '查询在线账号的 Muse 使用额度（免费版已用% + 额外的使用额度剩余），查完会自动保存到 Hedra 员工卡片上显示。单次最多 30 个，账号间自动间隔防限流。',
    inputSchema: {
      type: 'object',
      properties: {
        employees: { type: 'string', description: EMP_DESC },
        group: { type: 'string', description: '分组名（包含即可）' },
        limit: { type: 'number', description: '单次最多查多少个在线账号，默认 15，上限 30' },
      },
    },
    api: 'check_quota',
  },
  {
    name: 'hedra_worker_control',
    description: '对账号窗口做控制：刷新页面(reload)、切到前台(focus)、停止生成回复(stop_tasks)、处理待核实工号(resolve_pending_verify)、取消分批开窗(cancel_batch_job)。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['reload', 'focus', 'stop_tasks', 'resolve_pending_verify', 'cancel_batch_job'] },
        employees: { type: 'string', description: EMP_DESC },
        group: { type: 'string', description: '分组名（包含即可）' },
        groupId: { type: 'string', description: 'cancel_batch_job 时可选传分组ID' },
        decision: { type: 'string', enum: ['confirm_lock', 'release'], description: 'resolve_pending_verify 时使用' },
      },
      required: ['action'],
    },
    api: 'worker_control',
  },
  {
    name: 'hedra_manage_workers',
    description:
      '账号与分组管理：查分组/模板(list_groups)、新建或改名分组(save_group)、删分组(delete_group，需confirm:true)、改工号(set_employee)、移分组(assign_group)、改软件分类(update_software_group)、归档/恢复(set_archive，归档需confirm:true)、移除成员(remove_members，需confirm:true)、改话术模板(save_templates)、改设置(update_settings)。破坏性操作前先问用户确认。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'list_groups',
            'save_group',
            'delete_group',
            'set_employee',
            'assign_group',
            'update_software_group',
            'set_archive',
            'remove_members',
            'save_templates',
            'update_settings',
          ],
        },
        employees: { type: 'string', description: EMP_DESC },
        group: { type: 'string', description: '用于筛选的分组名' },
        groupId: { type: 'string' },
        groupName: { type: 'string' },
        name: { type: 'string', description: 'save_group 的分组名称' },
        employeeName: { type: 'string', description: 'set_employee 的新工号' },
        softwareGroup: { type: 'string' },
        mode: { type: 'string', enum: ['replace', 'toggle', 'clear'] },
        createIfMissing: { type: 'boolean' },
        kind: { type: 'string', description: 'set_archive 类型：waste / taken_over / suspended，传 null 取消归档' },
        note: { type: 'string' },
        releaseEmployeeIds: { type: 'boolean' },
        templates: { type: 'array', items: { type: 'string' } },
        patch: {
          type: 'object',
          description: 'update_settings 修改 Muse 群控设置（如背景开窗、自动连接、提醒阈值等）',
        },
        confirm: { type: 'boolean', description: '破坏性操作需先征得用户同意再传 true' },
      },
      required: ['action'],
    },
    api: 'manage_workers',
  },
  {
    name: 'hedra_automation',
    description:
      '群控自动化操作：查所有自动化状态(status)、查/改滑窗群发默认参数(batch_send_config)、查/改并启停值班轮巡(patrol_config / patrol_start / patrol_control)、管理定时任务(schedule_save / schedule_toggle / schedule_run_now / schedule_delete)、总表工号核对与自动配号(preview_sheet_sync / auto_assign_config / auto_assign_start / auto_assign_stop)。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'status',
            'batch_send_config',
            'patrol_config',
            'patrol_start',
            'patrol_control',
            'schedule_save',
            'schedule_toggle',
            'schedule_run_now',
            'schedule_delete',
            'preview_sheet_sync',
            'auto_assign_config',
            'auto_assign_start',
            'auto_assign_stop',
          ],
        },
        employees: { type: 'string', description: EMP_DESC },
        group: { type: 'string' },
        patch: {
          type: 'object',
          description:
            '修改配置对象。batch_send_config 可传：concurrency(并发窗口数1~20)、pipelineSend(false=严格好一个关一个)、maxOpenWindows(流水线总窗口上限)、keepAlreadyOpenWindows(false=发完把原本已开的窗口也关掉)、keepFailedOpenAfterFinalRetry(false=重试失败也关窗)、noWaitReply(true=发完就走)、closeDelaySec(关窗前复核秒数)、autoRetryRounds(自动重试轮数)；patrol_config / auto_assign_config 传对应配置字段',
        },
        config: {
          type: 'object',
          description: 'patrol_start / auto_assign_start 启动时的可选覆盖配置对象',
        },
        control: { type: 'string', enum: ['pause', 'resume', 'stop', 'next_wave_now'] },
        closeCurrentWave: { type: 'boolean' },
        task: { type: 'object', description: 'schedule_save 的定时任务配置' },
        id: { type: 'string', description: '定时任务 ID' },
        enabled: { type: 'boolean' },
        sheetUrl: { type: 'string' },
        confirm: { type: 'boolean' },
      },
      required: ['action'],
    },
    api: 'automation',
  },
  {
    name: 'hedra_firefox_pool',
    description:
      '火狐多容器管理全部操作：查容器实例与绑定状态(state，支持按 instanceId/search 精准筛选，含 Muse 与 Google 登录态)、改容器设置(update_settings)、新建/改名/删除实例(create_instance / rename_instance / delete_instance)、启动/关闭/清理实例(launch_instance / close_instance / prune_instance)、分配/取消分配账号(assign_accounts / unassign_accounts)、开/关标签页(open_tab / close_tabs / open_login_helper)、检测 Muse 登录态(check_login)、检测 Google 登录态(check_google_login)、自动登录 Google(login_google / cancel_login_google)、同步 Muse 登录(sync_muse_login / cancel_sync_muse_login)、导入外部火狐(import_external)、批量注册与兑换邀请码(batch_signup_state / batch_signup_start / batch_signup_stop / recover_signup_containers / redeem_unredeemed)。删除、取消分配、批量注册前先问用户确认并传 confirm:true。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'state',
            'update_settings',
            'create_instance',
            'rename_instance',
            'delete_instance',
            'launch_instance',
            'close_instance',
            'prune_instance',
            'import_external',
            'assign_accounts',
            'unassign_accounts',
            'open_tab',
            'open_login_helper',
            'close_tabs',
            'check_login',
            'check_google_login',
            'login_google',
            'cancel_login_google',
            'sync_muse_login',
            'cancel_sync_muse_login',
            'batch_signup_state',
            'batch_signup_start',
            'batch_signup_stop',
            'recover_signup_containers',
            'redeem_unredeemed',
          ],
        },
        instanceId: { type: 'string', description: '火狐实例 ID 或名称关键词，如 ff-23（state 时可只查该实例）' },
        search: { type: 'string', description: 'state 按邮箱/工号/容器名筛选绑定清单' },
        name: { type: 'string' },
        trashProfile: { type: 'boolean' },
        targetInstanceId: { type: 'string' },
        targetInstanceIds: { type: 'array', items: { type: 'string' } },
        employees: { type: 'string', description: EMP_DESC },
        group: { type: 'string' },
        accountId: { type: 'number', description: '单个账号 ID' },
        accountIds: { type: 'array', items: { type: 'number' } },
        email: { type: 'string', description: '单个账号邮箱' },
        emails: { type: 'array', items: { type: 'string' }, description: '账号邮箱列表' },
        url: { type: 'string' },
        active: { type: 'boolean' },
        focusWindow: { type: 'boolean' },
        closeTabAfterLogin: { type: 'boolean', description: 'login_google / sync_muse_login 登录完成后是否自动关标签页' },
        timeoutSec: { type: 'number', description: 'login_google 单号超时秒数' },
        otpTimeoutSec: { type: 'number', description: 'sync_muse_login 验证码超时秒数' },
        patch: {
          type: 'object',
          description:
            'update_settings 修改 FirefoxPoolSettings：enabled(总开关)、firefoxExecutablePath(火狐可执行文件路径)、maxAccountsPerBrowser(单实例容器上限 5~120)',
        },
        config: {
          type: 'object',
          description:
            'batch_signup_start 配置对象：支持 mode("tempmail"|"outlook")、outlookAccounts([{email,password,twoFactorCode?}])、skipBoundOutlook(boolean)、totalCount、instanceCount、perInstanceConcurrency、autoRedeemInvite 等',
        },
        confirm: { type: 'boolean' },
      },
      required: ['action'],
    },
    api: 'firefox_pool',
  },
  {
    name: 'hedra_flow_overview',
    description:
      '多模式批量创作工作台只读查询（覆盖 Flow生视频 / Flow生图 / GPT生图 / Dola生视频 / RH生视频 · Chrome/火狐双引擎）：查运行总览(summary：运行状态/当前模式 workbenchKind/火狐桥接状态 firefoxFlow/标签页/各状态任务数/运行中槽位/警报/全模式核心配置/近期日志)、筛选任务行列表(list_rows，含多参考图与音频字段)、查单行详情含描述词历史版本(get_row)、查账号轮换池状态与邮箱/标签/火狐绑定/生图与视频产出/异常与强制放行/各平台额度(list_accounts)、查火狐多容器 Flow 桥接状态(firefox_status)、查完整设置(get_settings)、查运行日志(logs)。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['summary', 'list_rows', 'get_row', 'list_accounts', 'firefox_status', 'get_settings', 'logs'],
          description: '默认 summary',
        },
        rowId: { type: 'string', description: 'get_row 时指定任务行 ID' },
        groupName: { type: 'string', description: 'get_row 时也可按图片组名/成片名查找' },
        status: { type: 'string', description: 'list_rows 按状态过滤（逗号分隔）：pending/assigned/running/done/generated/failed' },
        onlyFailed: { type: 'boolean', description: 'list_rows 只看失败行' },
        missingImage: { type: 'boolean', description: 'list_rows 只看缺图行（含缺第 2 张图）' },
        onlyDualImage: { type: 'boolean', description: 'list_rows 只看包含第 2 张图（双图/首尾帧）的行' },
        rowMode: { type: 'string', enum: ['VIDEO_FRAMES', 'VIDEO_REFERENCES'], description: 'list_rows 按生效生成模式过滤（VIDEO_FRAMES 帧模式 / VIDEO_REFERENCES 素材模式）' },
        forceRegenerate: { type: 'boolean', description: 'list_rows 只看已标重跑行' },
        reviewStatus: { type: 'string', description: 'list_rows 按审核状态过滤：pass/usable/reject/none' },
        vkReturnState: { type: 'string', description: 'list_rows 按 VK 打回状态过滤：pending_regen/running_regen/synced_back' },
        search: { type: 'string', description: '关键词搜索（组名/图1名/图2名/描述词/口播/报错，或账号邮箱/标签/ID）' },
        includePromptVersions: { type: 'boolean', description: 'list_rows 是否附带完整 V1/V2/V3 描述词历史版本' },
        onlySelected: { type: 'boolean', description: 'list_accounts 只看已勾选参与轮换池的账号' },
        state: { type: 'string', description: 'list_accounts 按状态过滤：queued/active/finished/exhausted/error/skipped/cooldown' },
        group: { type: 'string', description: 'list_accounts 按账号分组标签筛选' },
        onlyAbnormal: { type: 'boolean', description: 'list_accounts 只看异常账号' },
        onlyCooldown: { type: 'boolean', description: 'list_accounts 只看冷却/积分或生图额度耗尽账号' },
        onlyForceBypass: { type: 'boolean', description: 'list_accounts 只看今日已开启单号强制放行的账号' },
        onlyImageExhausted: { type: 'boolean', description: 'list_accounts 只看生图额度耗尽的账号' },
        level: { type: 'string', description: 'logs 按日志级别过滤：info/warn/error/success' },
        logLimit: { type: 'number', description: 'summary 返回的最近日志条数，默认 25' },
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
    },
    api: 'flow_overview',
  },
  {
    name: 'hedra_flow_tabs',
    description:
      '多模式工作台切换、任务标签页、目录绑定、媒体整理与全部设置修改：列标签(list)、切换标签(switch)、切换工作台模式(switch_workbench：video/image/gpt_image/dola_video/rh_video，同时切换对应独立账号池)、新建标签(add，可传 kind 指定模式)、重命名标签(rename)、左右移动标签顺序(move)、删除标签(delete，需 confirm:true)、绑定固定保存目录(bind_output_dir)、新建批次子目录(new_batch_folder)、把当前批成片归档到子目录(organize_output_dir)、整理归位任务媒体(organize_task_media，默认 execute:false 预览，实际执行需 execute:true 且 confirm:true)、修改 FlowPoolSettings 任意设置(update_settings)。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'list',
            'switch',
            'switch_workbench',
            'add',
            'rename',
            'move',
            'delete',
            'bind_output_dir',
            'new_batch_folder',
            'organize_output_dir',
            'organize_task_media',
            'update_settings',
          ],
        },
        kind: {
          type: 'string',
          enum: ['video', 'image', 'gpt_image', 'dola_video', 'rh_video'],
          description: 'switch_workbench / add 指定的工具模式：video=Flow生视频 / image=Flow生图 / gpt_image=GPT生图 / dola_video=Dola生视频 / rh_video=RH生视频',
        },
        tabId: { type: 'string', description: '任务标签 ID' },
        name: { type: 'string', description: '标签名称' },
        direction: { type: 'number', description: 'move 移动方向：-1 左移 / 1 右移' },
        folder: { type: 'string', description: 'bind_output_dir 的目录绝对路径' },
        targetSubdir: { type: 'string', description: 'organize_output_dir 的目标子目录名（可选）' },
        execute: { type: 'boolean', description: 'organize_task_media 是否实际执行（默认 false 只预览）' },
        suiteNames: { type: 'array', items: { type: 'string' }, description: 'organize_task_media 仅整理指定套名（可选）' },
        sourceRoot: { type: 'string', description: 'organize_task_media 源扫描目录（可选）' },
        patch: {
          type: 'object',
          description:
            'update_settings 设置补丁（支持 FlowPoolSettings 全字段：通用 materialDir/outputDir/outputBatchMode/clearBeforeBatch/backgroundLaunch/forceUseAccounts/enabledGroups/excludedGroups/accountBatches/activeBatchId/startOrderMode/generateRounds/multiRoundMode/accountIds/maxRetries/exhaustedCooldownHours/newProjectEvery/autoFlipOnReject/autoCreateFirstProject/autoDismissPopups；视频并发与参数 model/aspectRatio/duration/mode/resolution/interval/costPerTask/maxPerAccount/maxPerChunk/fallbackChunk/batchSize/maxConcurrent/batchIntervalSec；Flow生图独立参数 imageBrowserEngine("chrome"|"firefox")/imageModel("nano_banana_2_1"|"nano_banana_pro"|"nano_banana_2_lite")/imageThinkingLevel("low"|"medium"|"high")/imageAspectRatio/imageCount(1~4)/imageDownloadRes("1K"|"2K"|"4K")/imageFallback1k/imageUploadCompressMode("original"|"auto_on_slow"|"always_jpg")/imagePerAccountConcurrency(1~6)/imageSubmitDelaySec/imageMaxConcurrent(Chrome1~10,火狐1~20)/imageBatchSize/imageRoundBatchSize/imageMaxPerAccount；GPT生图 gptPerChat/gptAspectRatio/gptCollageMode/gptWebSearch/gptSearchHint/gptMaxPerAccount；Dola视频 dolaModel/dolaDuration/dolaAspectRatio/dolaMaxPerAccount；RH视频 rhModule/rhDuration/rhResolutionMp/rhAspectRatio/rhPlus/rhMaxPerAccount/rhDefaultAudioPath）',
        },
        confirm: { type: 'boolean', description: '危险/改动文件操作二次确认' },
      },
      required: ['action'],
    },
    api: 'flow_tabs',
  },
  {
    name: 'hedra_flow_rows',
    description:
      '工作台任务行、多参考图/首尾帧、音频绑定、单行模式与描述词版本全部操作：导入/追加任务表(set_rows，支持 endImageName、extraImageNames 多参考图与可选 mode；覆盖非空表需 confirm:true)、删除行(delete_rows，需 confirm:true)、查找素材图片(find_assets)、刷新图片存在性(refresh_images)、检测已生成成片(check_generated)、修改单行描述词/图1/图2/单行模式/组名并可选重跑(update_row)、按路径换图1或图2(set_row_image)、按文件名设置图2(set_end_image_by_name)、清空图2(clear_end_image)、互换图1与图2(swap_row_images)、批量切换单行生成模式(set_rows_mode)、为 RH 数字人行绑定音频(set_row_audio)、列同套候选图(list_sibling_images)、切换描述词历史版本(switch_prompt_version)、拆分复制子任务行(split_row)、水平翻转图1/图2/两张并可选重跑(flip_rows)、设置是否替换旧成片(set_replace_old)、重置行状态(reset_rows)、取消重跑标记(cancel_regenerate)、批量匹配标记问题行(mark_problem_rows)。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'set_rows',
            'delete_rows',
            'find_assets',
            'refresh_images',
            'check_generated',
            'update_row',
            'set_row_image',
            'set_end_image_by_name',
            'clear_end_image',
            'swap_row_images',
            'set_rows_mode',
            'set_row_audio',
            'list_sibling_images',
            'switch_prompt_version',
            'split_row',
            'flip_rows',
            'set_replace_old',
            'reset_rows',
            'cancel_regenerate',
            'mark_problem_rows',
          ],
        },
        rows: {
          type: 'array',
          items: { type: 'object' },
          description: 'set_rows / mark_problem_rows 的任务行数组（每项含 imageName, groupName, prompt, 可选 endImageName, extraImageNames, mode("VIDEO_FRAMES"|"VIDEO_REFERENCES"), spokenScript）',
        },
        mode: { type: 'string', enum: ['replace', 'append'], description: 'set_rows 模式：replace 覆盖 / append 追加' },
        opts: { type: 'object', description: 'set_rows / mark_problem_rows 的附加选项（如 keepOldVideo, preserveSpokenScript, promptNote, appendUnmatched, autoStart, onlyChangedPrompts）' },
        rowId: { type: 'string', description: '单行操作指定行 ID' },
        rowIds: { type: 'array', items: { type: 'string' }, description: '批量操作指定行 ID 列表' },
        groupName: { type: 'string', description: '按组名定位单行（或 list_sibling_images）' },
        groupNames: { type: 'array', items: { type: 'string' }, description: '按组名批量定位多行' },
        newGroupName: { type: 'string', description: 'update_row / split_row 修改或指定的新组名' },
        sourceRowId: { type: 'string', description: 'split_row 原行 ID' },
        sourceGroupName: { type: 'string', description: 'split_row 按原组名定位' },
        sourcePrompt: { type: 'string', description: 'split_row / update_row 顺带更新原行描述词' },
        prompt: { type: 'string', description: '新的描述词' },
        imageName: { type: 'string', description: '新的第 1 张图文件名' },
        imagePath: { type: 'string', description: '图片绝对路径（set_row_image 配合 slot 可用于图1或图2）' },
        endImageName: { type: 'string', description: 'update_row / set_end_image_by_name：第 2 张图（尾帧/参考图2）文件名，传空字符串可清空' },
        endImagePath: { type: 'string', description: 'update_row：第 2 张图本地绝对路径' },
        audioPath: { type: 'string', description: 'set_row_audio：音频文件绝对路径（RH 数字人用）' },
        clearEndImage: { type: 'boolean', description: 'update_row：true 时移除第 2 张图退回单图' },
        slot: { type: 'string', enum: ['primary', 'end'], description: 'set_row_image：primary=主图/首帧（默认），end=第 2 张图/尾帧' },
        rowMode: { type: 'string', enum: ['VIDEO_FRAMES', 'VIDEO_REFERENCES', 'global'], description: 'update_row / set_rows_mode：单行生成模式（VIDEO_FRAMES=帧模式首尾帧，VIDEO_REFERENCES=素材模式参考图，global=恢复跟随全局）' },
        materialDir: { type: 'string', description: 'find_assets 可选先更新素材目录' },
        folder: { type: 'string', description: 'check_generated 可选指定检测目录' },
        version: { type: 'number', description: 'switch_prompt_version 目标版本号（1=V1, 2=V2...）' },
        targetVersion: { type: 'number', description: 'update_row 可选指定切换版本号' },
        markRegen: { type: 'boolean', description: '是否标记强制重跑' },
        autoStart: { type: 'boolean', description: '修改后是否立即启动生成' },
        fromStart: { type: 'boolean', description: '启动时是否从头选号' },
        keepOldVideo: { type: 'boolean', description: '重跑时是否保留旧视频（true=不替换旧视频）' },
        flip: { type: 'boolean', description: 'flip_rows：true=翻转，false=取消翻转' },
        rerun: { type: 'boolean', description: 'flip_rows 翻转后是否立刻重跑' },
        target: { type: 'string', enum: ['primary', 'end', 'both'], description: 'flip_rows：翻转目标，primary=主图(默认) / end=图2 / both=两张都翻转' },
        value: { type: 'boolean', description: 'set_replace_old 的值' },
        onlyFailed: { type: 'boolean', description: 'reset_rows 是否只重置失败行' },
        confirm: { type: 'boolean', description: '覆盖或删除任务行时的二次确认' },
      },
      required: ['action'],
    },
    api: 'flow_rows',
  },
  {
    name: 'hedra_flow_run',
    description:
      '多模式工作台运行控制、账号池控制（支持按 accountId/accountIds 或 email/emails 操作）与火狐多容器 Flow 引擎控制：开始生成(start)、仅运行选中行补跑/重跑(start_selected)、暂停(pause)、继续(resume)、停止本标签或全部标签(stop)、清除警报横幅(ack_alert)、仅手动打开账号浏览器不入池(open_account_manual)、跳过当前运行账号(skip_account)、跳过并标记异常/移出池(skip_and_mark)、清空账号已保存项目链接(clear_project)、清除额度/积分冷却(clear_cooldown)、强制使用账号/开关全局强制使用(force_use_accounts：当日放行今日异常与冷却，传 global:true/false 可开关全局强制使用)、增加或清除异常标记(mark_abnormal)、火狐 Flow 多容器控制(firefox_status / firefox_launch / firefox_close / firefox_open_account)。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'start',
            'start_selected',
            'pause',
            'resume',
            'stop',
            'ack_alert',
            'open_account_manual',
            'skip_account',
            'skip_and_mark',
            'clear_project',
            'clear_cooldown',
            'force_use_accounts',
            'mark_abnormal',
            'firefox_status',
            'firefox_launch',
            'firefox_close',
            'firefox_open_account',
          ],
        },
        fromStart: { type: 'boolean', description: 'true=从第1个号开始，false=接着上次进度继续' },
        rowIds: { type: 'array', items: { type: 'string' }, description: 'start / start_selected 指定行 ID 列表' },
        groupNames: { type: 'array', items: { type: 'string' }, description: 'start / start_selected 按组名指定行' },
        mode: { type: 'string', description: 'start_selected 时传 supplement(补跑) 或 regenerate(重跑)；mark_abnormal 时传 inc(标记异常) 或 clear(清除异常)' },
        stopAll: { type: 'boolean', description: 'stop 时 true=停止所有正在运行的任务标签' },
        accountId: { type: 'number', description: '目标账号 ID' },
        accountIds: { type: 'array', items: { type: 'number' }, description: '批量账号 ID 列表' },
        email: { type: 'string', description: '目标账号邮箱（所有单号/批量账号操作均可直接传邮箱）' },
        emails: { type: 'array', items: { type: 'string' }, description: '批量账号邮箱列表' },
        global: { type: 'boolean', description: 'force_use_accounts 时可选传 true/false 同步开启或关闭全局「⚡ 强制使用」开关' },
        focus: { type: 'boolean', description: 'firefox_launch 启动火狐窗口时是否置顶聚焦（默认 true）' },
        pid: { type: 'number', description: 'skip_and_mark 可用浏览器 PID 匹配' },
        markAbnormal: { type: 'boolean', description: 'skip_and_mark 是否标记异常账号（默认 true）' },
        uncheckFromPool: { type: 'boolean', description: 'skip_and_mark 是否顺带移出轮换池' },
        reason: { type: 'string', description: '跳过原因备注' },
      },
      required: ['action'],
    },
    api: 'flow_run',
  },
  {
    name: 'hedra_flow_review',
    description:
      'Flow 素材快速审核全套操作：扫描输出目录成片与历史版本(scan)、标记任务行审核状态(set_row_status：pass合格/usable勉强可用/reject淘汰/null清空)、保存审核结果到 review.json 并同步任务行(save)、移动归档已选或淘汰视频文件(move，改动本地文件需 confirm:true)。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['scan', 'set_row_status', 'save', 'move'] },
        customDir: { type: 'string', description: 'scan 自定义扫描目录（不填用当前批次目录）' },
        onlyCurrentTasks: { type: 'boolean', description: 'scan 是否只扫当前任务行相关成片（默认 true）' },
        includeOldVersions: { type: 'boolean', description: 'scan 是否包含旧版本/淘汰目录视频（默认 false）' },
        rowIds: { type: 'array', items: { type: 'string' }, description: 'set_row_status 指定行 ID' },
        groupNames: { type: 'array', items: { type: 'string' }, description: 'set_row_status 按组名指定行' },
        status: { type: 'string', description: 'set_row_status 状态：pass / usable / reject，留空或 null 清空' },
        rootDir: { type: 'string', description: 'save / move 目录（可选）' },
        batchName: { type: 'string', description: 'save / move 批次名（可选）' },
        statuses: { type: 'object', description: '视频绝对路径 -> pass|usable|reject 的映射表' },
        mode: { type: 'string', enum: ['selected', 'reject'], description: 'move 归档方向：selected(合格+勉强→已选素材) / reject(不合格→不合格目录)' },
        preserveHierarchy: { type: 'boolean', description: 'move 是否保留子目录层级' },
        groupKey: { type: 'string', description: 'move 可选只移动某一个分组' },
        confirm: { type: 'boolean', description: 'move 移动文件前必须传 true 确认' },
      },
      required: ['action'],
    },
    api: 'flow_review',
  },
  {
    name: 'hedra_flow_vk',
    description:
      'Flow 与 VideoKit (VK) 联动全部操作：查询 VK 桥接连接与实例状态(status)、列出可重推的 VK 批次与分组(list_batches)、预览将推送到 VK 的载荷而不实际推送(preview_push)、推送成片和口播/元数据到 VK(push)。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'list_batches', 'preview_push', 'push'] },
        vkBatchPath: { type: 'string', description: '重推历史 VK 批次时的目录绝对路径（可选）' },
        scope: { type: 'string', enum: ['all', 'suite', 'selected', 'approved'], description: '推送范围：all全部/suite某套/selected指定行/approved已审核通过' },
        suiteName: { type: 'string', description: 'scope=suite 时的套名' },
        rowIds: { type: 'array', items: { type: 'string' }, description: 'scope=selected 时的行 ID 列表' },
        groupNames: { type: 'array', items: { type: 'string' }, description: 'scope=selected 时也可按组名指定' },
        folderMode: { type: 'string', enum: ['suite', 'selected_assets'], description: '目录模式' },
        autoAnalyze: { type: 'boolean', description: '推送后 VK 是否自动分析' },
        replace: { type: 'boolean', description: '是否替换 VK 中已有同批素材' },
        fillMissingScripts: { type: 'boolean', description: '是否补全缺失口播文案' },
        targetInstanceId: { type: 'string', description: '多开 VK 时指定目标实例 ID' },
        targetMode: { type: 'string', enum: ['dev', 'packaged', 'all'], description: '目标 VK 版本' },
        targetPort: { type: 'number', description: '指定目标 VK 端口' },
        scriptOverrides: { type: 'object', description: '口播文案覆盖映射（可选）' },
      },
      required: ['action'],
    },
    api: 'flow_vk',
  },
  {
    name: 'hedra_accounts',
    description:
      '账号库全套管理：总览统计(summary)、多条件筛选列表(list：支持关键词/状态/排除今日可用/标签包含与排除/Muse与Google云端状态/火狐绑定/已打开状态)、查看指定账号详情(get)、批量添加或导入账号(add)、批量打标签/移除标签/写备注(update_meta)、全局分组管理(list_groups / add_group / rename_group / delete_group)、删除账号(delete，需 confirm:true)。默认脱敏不返回明文密码和 2FA。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['summary', 'list', 'get', 'add', 'update_meta', 'list_groups', 'add_group', 'rename_group', 'delete_group', 'delete'],
        },
        accountIds: { type: 'array', items: { type: 'number' }, description: '目标账号 ID 列表' },
        emails: { type: 'array', items: { type: 'string' }, description: '目标账号邮箱列表（也可直接传邮箱）' },
        keyword: { type: 'string', description: 'list 关键词搜索（匹配邮箱/备注/标签）' },
        status: { type: 'array', items: { type: 'string' }, description: 'list 状态筛选，如 ["waiting","error","success","running","waiting_for_action"]' },
        tags: { type: 'array', items: { type: 'string' }, description: 'list 包含任一标签；或 add 时的默认标签' },
        excludeTags: { type: 'array', items: { type: 'string' }, description: 'list 不包含任一标签（含任意一个即排除）' },
        excludeTodaySuccess: { type: 'boolean', description: 'list 一键排除今日可用账号' },
        onlyTodaySuccess: { type: 'boolean', description: 'list 只看今日可用账号' },
        museCloudState: { type: 'string', enum: ['connected', 'disconnected', 'unchecked'], description: 'list 按 Muse 云端连接状态筛选' },
        googleMuseState: { type: 'string', enum: ['linked', 'disconnected', 'unchecked'], description: 'list 按 Google 关联状态筛选' },
        hasFirefox: { type: 'boolean', description: 'list 是否已绑定火狐容器' },
        openOnly: { type: 'boolean', description: 'list 仅看当前已打开的账号' },
        includeSecrets: { type: 'boolean', description: '是否返回明文 password/twoFactorCode（默认 false 脱敏）' },
        limit: { type: 'number', description: '分页条数（默认 100，最大 500）' },
        offset: { type: 'number', description: '分页偏移量' },
        accounts: {
          type: 'array',
          description: 'add 账号对象数组 [{email, password, twoFactorCode?, tags?, note?}]',
          items: { type: 'object' },
        },
        text: { type: 'string', description: 'add 多行文本导入（每行「邮箱----密码----2FA」）' },
        upsert: { type: 'boolean', description: 'add 时若邮箱已存在是否更新其凭据（默认 false 跳过重复）' },
        addTags: { type: 'array', items: { type: 'string' }, description: 'update_meta 追加标签' },
        removeTags: { type: 'array', items: { type: 'string' }, description: 'update_meta 移除标签' },
        setTags: { type: 'array', items: { type: 'string' }, description: 'update_meta 覆盖整套标签' },
        note: { type: 'string', description: 'update_meta 覆盖备注' },
        appendNote: { type: 'string', description: 'update_meta 追加备注' },
        group: { type: 'string', description: 'add_group / delete_group 分组名' },
        oldName: { type: 'string', description: 'rename_group 原分组名' },
        newName: { type: 'string', description: 'rename_group 新分组名（同步迁移所有账号标签）' },
        confirm: { type: 'boolean', description: 'delete / delete_group 必须先向用户确认并传 true' },
      },
      required: ['action'],
    },
    api: 'accounts',
  },
  {
    name: 'hedra_account_tasks',
    description:
      '账号批量任务与浏览器控制：启动任意账号任务(run：支持全部 43 种平台登录/建号/维护任务，包括 google/gmail/firefox_gmail/outlook/flow/chatgpt/chatgpt_G/dola_G/runninghub/runninghub_G/grok/grok_G/kling_G/minimax_audio_G/elevenlabs/elevenlabs_G/vidu/vidu_G/pixverse/pixverse_G/byteplus/byteplus_G/runway/runway_G/colossyan/colossyan_G/leonardo/leonardo_G/heygen/heygen_email/dreamina/dreamina_G/hailuo_G/muse/muse_invite/muse_connect/muse_disconnect/muse_collect/muse_privacy/muse_reset/google_2fa/google_pwd)、停止运行中任务(stop)、重置状态(reset_status)、打开 Chrome 或火狐容器并支持一次打开多链接(open_browsers)、关闭 Chrome/火狐/全部(close_browsers)、查询实时打开状态(browser_states：按 Chrome/火狐分引擎返回)、批量开启 Chrome 开发者模式(enable_dev_mode)、账号情况检测(fb_ban_check_start/stop/status/history)。google_2fa / google_pwd / muse_disconnect / muse_reset 需先问用户确认并传 confirm:true。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'run',
            'stop',
            'reset_status',
            'open_browsers',
            'close_browsers',
            'browser_states',
            'enable_dev_mode',
            'fb_ban_check_start',
            'fb_ban_check_stop',
            'fb_ban_check_status',
            'fb_ban_check_history',
          ],
        },
        type: {
          type: 'string',
          enum: [
            'google',
            'google_2fa',
            'google_pwd',
            'email',
            'gmail',
            'firefox_gmail',
            'outlook',
            'flow',
            'heygen',
            'heygen_email',
            'dreamina',
            'dreamina_G',
            'hailuo_G',
            'dola_G',
            'runninghub',
            'runninghub_G',
            'grok',
            'grok_G',
            'kling_G',
            'minimax_audio_G',
            'elevenlabs',
            'elevenlabs_G',
            'vidu',
            'vidu_G',
            'pixverse',
            'pixverse_G',
            'byteplus',
            'byteplus_G',
            'runway',
            'runway_G',
            'colossyan',
            'colossyan_G',
            'chatgpt',
            'chatgpt_G',
            'leonardo',
            'leonardo_G',
            'muse',
            'muse_invite',
            'muse_connect',
            'muse_disconnect',
            'muse_collect',
            'muse_privacy',
            'muse_reset',
          ],
          description: 'run 的任务类型（完整 43 种）',
        },
        accountIds: { type: 'array', items: { type: 'number' }, description: '目标账号 ID 列表' },
        emails: { type: 'array', items: { type: 'string' }, description: '目标账号邮箱列表' },
        targetUrl: { type: 'string', description: 'run 可选目标网址' },
        runOptions: { type: 'object', description: 'run 可选附加选项（如 autoCloseAfterSignup / autoCloseAfterDisconnect / newPassword / newPasswordMap 等）' },
        newPassword: { type: 'string', description: 'type=google_pwd 时统一指定的新密码（至少 8 位）' },
        newPasswordMap: { type: 'object', description: 'type=google_pwd 时按账号 ID 分别指定新密码 { "123": "NewPwd..." }' },
        engine: { type: 'string', enum: ['chrome', 'firefox', 'all'], description: 'open_browsers(chrome|firefox) 或 close_browsers(all|chrome|firefox)' },
        urls: { type: 'array', items: { type: 'string' }, description: 'open_browsers 支持传入多个网址同时打开多个标签页' },
        url: { type: 'string', description: 'open_browsers 单个网址或换行分隔的多网址' },
        concurrency: { type: 'number', description: 'enable_dev_mode 或 fb_ban_check_start 的并发数' },
        tagName: { type: 'string', description: 'fb_ban_check_start 封号标签名' },
        verificationTagName: { type: 'string', description: 'fb_ban_check_start 需验证标签名' },
        checkFbBan: { type: 'boolean', description: 'fb_ban_check_start 是否检测 FB 封号邮件（默认 true）' },
        checkGmailLogin: { type: 'boolean', description: 'fb_ban_check_start 是否检测邮箱未登录/需验证（默认 true）' },
        checkMuseQuota: { type: 'boolean', description: 'fb_ban_check_start 是否同时检测 Muse 额度（默认 false）' },
        limit: { type: 'number', description: 'fb_ban_check_history 返回条数' },
        confirm: { type: 'boolean', description: '高风险任务（google_2fa / google_pwd / muse_disconnect / muse_reset）需传 true' },
      },
      required: ['action'],
    },
    api: 'account_tasks',
  },
  {
    name: 'hedra_passwords',
    description:
      '本地密码批量修改、老密码备份与一键回滚、2FA 更换备份查询：查看老密码备份(list_backups)、批量改本地密码并自动先备份老密码(update_local，需 confirm:true)、一键恢复整批或单号老密码(restore_backup，需 confirm:true)、查看 2FA 更换历史备份(list_2fa_backups)。默认脱敏显示。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list_backups', 'update_local', 'restore_backup', 'list_2fa_backups'] },
        accountIds: { type: 'array', items: { type: 'number' }, description: '目标账号 ID 列表' },
        emails: { type: 'array', items: { type: 'string' }, description: '目标账号邮箱列表' },
        unifiedPassword: { type: 'string', description: 'update_local 统一新密码' },
        updates: { type: 'array', items: { type: 'object' }, description: 'update_local 逐个修改 [{id, password}]' },
        note: { type: 'string', description: '备份备注' },
        batchId: { type: 'string', description: 'restore_backup 的备份批次 ID' },
        includeSecrets: { type: 'boolean', description: '是否显示完整明文（默认 false 脱敏）' },
        limit: { type: 'number', description: '返回条数上限' },
        confirm: { type: 'boolean', description: 'update_local / restore_backup 必须先向用户确认并传 true' },
      },
      required: ['action'],
    },
    api: 'passwords',
  },
  {
    name: 'hedra_muse_invites',
    description:
      'Muse 邀约码库管理：查看码池与已收集邀约码(state)、添加待兑现邀约码(add_codes)、修改最大使用次数(update_max_uses)、将已收集码转入待兑现池(transfer_collected_to_pool)、删除指定待兑现码(remove_code，需 confirm:true)、清理已用尽码(clear_exhausted，需 confirm:true)、重置账号兑现记录(reset_redemptions，需 confirm:true)、删除单个已收集码(remove_collected，需 confirm:true)、清空全部已收集码(clear_collected，需 confirm:true)。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'state',
            'add_codes',
            'remove_code',
            'update_max_uses',
            'clear_exhausted',
            'transfer_collected_to_pool',
            'reset_redemptions',
            'remove_collected',
            'clear_collected',
          ],
        },
        codes: { type: 'array', items: { type: 'string' }, description: '邀约码列表' },
        rawText: { type: 'string', description: 'add_codes 原始文本（支持换行/逗号/链接提取）' },
        code: { type: 'string', description: 'remove_code / remove_collected / update_max_uses 指定单个邀约码' },
        maxUses: { type: 'number', description: '最大使用次数' },
        emails: { type: 'array', items: { type: 'string' }, description: 'reset_redemptions 目标邮箱列表' },
        confirm: { type: 'boolean', description: '删除/清理/重置操作需传 true' },
      },
      required: ['action'],
    },
    api: 'muse_invites',
  },
  {
    name: 'hedra_settings',
    description:
      '读取或修改 Hedra 应用全局设置（并发数 maxConcurrentTasks 1~20、运行开关 runFlag、完成后自动关窗 autoCloseBrowserOnSuccess、关窗延迟、是否允许人工人机验证 allowManualGoogleRecaptcha、浏览器路径等），以及查询或临时暂停防抢焦点守卫(focus_guard_status / focus_guard_pause)。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'update', 'focus_guard_status', 'focus_guard_pause'] },
        patch: {
          type: 'object',
          description: 'update 要修改的设置字段，如 { maxConcurrentTasks: 3, autoCloseBrowserOnSuccess: true, runFlag: true }',
        },
        minutes: { type: 'number', description: 'focus_guard_pause 临时暂停分钟数（传 0 恢复守护）' },
      },
      required: ['action'],
    },
    api: 'settings',
  },
];

const INSTRUCTIONS = `你可以通过这些工具操控用户的「Hedra 群控软件」，涵盖全部三大核心工作台（共 34 个工具，v1.4.0）：
1. **账号库、批量维护与全局设置**（hedra_accounts / hedra_account_tasks / hedra_passwords / hedra_muse_invites / hedra_settings）：筛选/增删改账号与标签备注分组（含原子改分组名）、触发全部 43 种批量登录/建号/解绑/换2FA/换密码任务、查 Chrome/火狐实时开窗状态、开启 Chrome 开发者模式、检测 FB 封号、开关 Chrome/火狐多链接、本地改密与老密码回滚、管理邀约码库、调整并发与防抢焦点守卫。
2. **Muse AI 群控 & 火狐多容器**（hedra_overview / hedra_list_workers / hedra_prepare_send / hedra_confirm_send / hedra_check_quota / hedra_automation / hedra_firefox_pool 等）：管理 Muse 员工账号与火狐容器，支持检测与自动登录火狐容器 Google/Muse 登录态（check_google_login / login_google）。
3. **多模式批量创作工作台**（hedra_flow_overview / hedra_flow_tabs / hedra_flow_rows / hedra_flow_run / hedra_flow_review / hedra_flow_vk）：统一覆盖 **Flow生视频 / Flow生图 / GPT生图 / Dola生视频 / RH生视频** 五大模式，支持 Chrome CDP 与火狐多容器双引擎（firefox_status / firefox_launch / firefox_open_account）、独立视频/生图并发与批次配置、⚡ 强制使用（force_use_accounts，当日放行今日异常与冷却，也支持开关全局强制使用）、多参考图/音频绑定、任务标签切换与模式切换、素材快速审核与推送 VideoKit。
你是通过 Hedra 去操作浏览器的，不直接碰浏览器；Hedra 软件没开时工具不可用。
- Muse 员工用工号称呼，如「员工012」；范围可写「001-050」。分组如「主力组」。
- 查询类工具可以按需直接调用；破坏性或高风险操作（删除账号/分组、换2FA、自动/本地改密码、回滚密码、Muse 解绑/重置、删除邀约码、Flow 覆盖/删除/移动文件）必须先向用户确认后再传 confirm:true。
- Muse 发消息/重发一律两步：先 hedra_prepare_send / hedra_prepare_resend 预览，把名单和完整内容给用户看，用户明确说「发」之后才调用 hedra_confirm_send。没有用户同意绝不发送。如果用户指定了窗口上限（如「最多15个」「原本开着的也要关」），直接在 hedra_prepare_send 的 config 或 hedra_automation(action=batch_send_config) 里改好（concurrency / pipelineSend:false / keepAlreadyOpenWindows:false / keepFailedOpenAfterFinalRetry:false），不要让用户自己去界面点。
- Muse 审核（需要点允许）用户已授权你自行处理：用 hedra_list_approvals 看内容，hedra_respond_approval 处理，处理后向用户说明点了谁、请求是什么；内容可疑时先问用户。
- 打开/关闭账号、巡一遍、火狐登录检测/自动登录是后台任务，返回 jobId，用 hedra_job 查结果。
- 没打开的账号看不到最新对话；要看回复需先打开。
- 如需查看页面上尚未做成专门工具的信息，可使用 hedra_page_action；先用 1~3 个账号试跑确认脚本有效后再批量，不要用它修改设置、删除或退出登录（除非用户明确同意）。
- 用户在讨论别的事（如写代码）时不要调用这些工具。`;

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
function replyError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: params?.protocolVersion || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'hedra-muse-pool', version: '1.4.0' },
      instructions: INSTRUCTIONS,
    });
  }
  if (method === 'notifications/initialized' || method?.startsWith('notifications/')) return;
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') {
    return reply(id, { tools: TOOLS.map(({ api, ...t }) => t) });
  }
  if (method === 'tools/call') {
    const tool = TOOLS.find((t) => t.name === params?.name);
    if (!tool) return replyError(id, -32602, '没有这个工具：' + params?.name);
    try {
      const res = await callApi(tool.api, params?.arguments || {});
      const ok = res && res.ok;
      const text = ok ? JSON.stringify(res.result, null, 1) : '出错：' + (res?.error || '未知错误');
      return reply(id, { content: [{ type: 'text', text }], isError: !ok });
    } catch (e) {
      return reply(id, { content: [{ type: 'text', text: '出错：' + e.message }], isError: true });
    }
  }
  if (id !== undefined) replyError(id, -32601, '不支持的方法：' + method);
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    handle(msg).catch((e) => msg.id !== undefined && replyError(msg.id, -32603, String(e?.message || e)));
  }
});
