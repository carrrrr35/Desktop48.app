import type { WebContents } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  assertRoomWriteAllowed,
  cleanupRoomQChatSessions,
  handleRoomQChatEnter,
  handleRoomQChatLeave,
  readRoomQChatHistory,
  resetRoomQChatSessions,
  sendRoomMessage,
} from '../src/main/pocket48/pocket-room-qchat'

/**
 * 房间发言会话层（pocket-room-qchat.ts）：订阅登记与失败摘除、发送冷却、
 * 回显合成、退订销毁。协议客户端与口袋接口整体 mock，只验会话表状态机
 * （TCP 行为不在这层）。
 */

const { clientMock, authMock, sendMock, expireAuthMock } = vi.hoisted(() => ({
  clientMock: {
    /** 构造出的实例（按序） */
    instances: [] as Array<{
      connected: boolean
      options: Record<string, unknown>
      connectCalls: number
      subscribeCalls: Array<{ serverId: string, channelId: string, preferVisitor: boolean }>
      unsubscribeCalls: Array<{ serverId: string, channelId: string }>
      sendCalls: unknown[]
      historyCalls: unknown[]
      destroyCalls: number
    }>,
    /** connect 行为覆写：抛错即模拟连接失败 */
    connectImpl: null as null | (() => Promise<void>),
    /** subscribeChannel 行为覆写 */
    subscribeImpl: null as null | (() => Promise<void>),
    /** unsubscribeChannel 行为覆写（挂起即模拟服务端不响应退订） */
    unsubscribeImpl: null as null | (() => Promise<void>),
    /** sendMessage 覆写；默认回成功 ACK */
    sendImpl: null as null | (() => Promise<{ msgIdClient: string, msgIdServer: string, time: number }>),
    /** getHistoryMessages 覆写；默认空页 */
    historyImpl: null as null | ((input: unknown) => Promise<any[]>),
  },
  authMock: {
    credentials: { accid: 'acc-me', token: 'im-token' } as { accid: string, token: string },
    generation: 0,
    profile: {
      userId: '999',
      nickname: '我',
      avatar: '/avatar.jpg',
      level: 12,
      roleId: 0,
      vip: false,
      pfUrl: '',
      teamLogo: '',
      badge: [] as string[],
    },
    /** getImCredentials 抛错（凭据失效） */
    credentialsImpl: null as null | (() => Promise<{ accid: string, token: string }>),
    /** 发言资料延迟 / 替换（模拟等待期间发生账号切换） */
    profileImpl: null as null | (() => Promise<{
      userId: string
      nickname: string
      avatar: string
      level: number
      roleId: number
      vip: boolean
      pfUrl: string
      teamLogo: string
      badge: string[]
    }>),
    /** 未设置权限时，主进程应阻止推送与发言。 */
    permissions: {} as Record<string, { cdTime: number, sendText?: boolean, serverId?: string } | Error>,
  },
  sendMock: { calls: [] as unknown[][] },
  expireAuthMock: vi.fn(),
}))

vi.mock('../src/main/pocket48/nim-qchat', () => ({
  isFatalAuthError: (error: unknown) => {
    const code = (error as { code?: number } | null)?.code
    return code === 302 || code === 403 || code === 422
  },
  NimQChatClient: class {
    connected = false
    connection = Symbol('QChat connection')
    options: Record<string, unknown>
    connectCalls = 0
    subscribeCalls: Array<{ serverId: string, channelId: string, preferVisitor: boolean }> = []
    unsubscribeCalls: Array<{ serverId: string, channelId: string }> = []
    sendCalls: unknown[] = []
    historyCalls: unknown[] = []
    destroyCalls = 0

    constructor(options: Record<string, unknown>) {
      this.options = options
      clientMock.instances.push(this)
    }

    async connect(): Promise<void> {
      this.connectCalls++
      if (clientMock.connectImpl)
        await clientMock.connectImpl()
      this.connected = true
      ;(this.options.onConnected as (() => void) | undefined)?.()
    }

    confirmedConnection(serverId: string, channelId: string): symbol | undefined {
      const subscribed = this.subscribeCalls.some(call => call.serverId === serverId && call.channelId === channelId)
      return this.connected && subscribed ? this.connection : undefined
    }

    async subscribeChannel(serverId: string, channelId: string, preferVisitor = false): Promise<void> {
      if (clientMock.subscribeImpl)
        await clientMock.subscribeImpl()
      this.subscribeCalls.push({ serverId, channelId, preferVisitor })
    }

    async unsubscribeChannel(serverId: string, channelId: string): Promise<void> {
      if (clientMock.unsubscribeImpl)
        await clientMock.unsubscribeImpl()
      this.unsubscribeCalls.push({ serverId, channelId })
    }

    async sendMessage(input: unknown): Promise<{ msgIdClient: string, msgIdServer: string, time: number }> {
      this.sendCalls.push(input)
      if (clientMock.sendImpl)
        return clientMock.sendImpl()
      return { msgIdClient: 'ack-client-1', msgIdServer: 'ack-server-1', time: 1728000009 }
    }

    async getHistoryMessages(input: unknown): Promise<any[]> {
      this.historyCalls.push(input)
      return clientMock.historyImpl ? clientMock.historyImpl(input) : []
    }

    destroy(): void {
      this.destroyCalls++
      this.connected = false
    }
  },
}))

vi.mock('../src/main/pocket48/pocket-auth', () => ({
  IM_APP_KEY: 'fixed-app-key',
  getImCredentials: async () => (authMock.credentialsImpl ? authMock.credentialsImpl() : authMock.credentials),
  getSessionGeneration: () => authMock.generation,
  getRoomSenderProfile: async () => (authMock.profileImpl ? authMock.profileImpl() : authMock.profile),
  getRoomPermissions: async (channelId: string) => {
    const permission = authMock.permissions[channelId]
    if (permission instanceof Error)
      throw permission
    return permission ? { channelId, sendText: true, roomRole: '0', followFlag: true, hasMsgBoard: true, ...permission } : null
  },
  expireStoredAuth: expireAuthMock,
}))

vi.mock('../src/main/pocket48/client-profile', () => ({
  nimIdentity: () => ({ sdkVersion: 92012, packageName: 'com.pocket.snh48.activity' }),
}))

vi.mock('../src/main/ipc/send', () => ({
  sendIpc: (...args: unknown[]) => {
    sendMock.calls.push(args)
  },
}))

/** 假 WebContents：只实现 destroyed 事件三件套，另暴露监听计数与触发 */
type FakeSender = WebContents & { listenerCount: () => number, emitDestroyed: () => void }

function fakeSender(): FakeSender {
  const listeners = new Set<() => void>()
  const sender = {
    isDestroyed: () => false,
    once: (event: string, listener: () => void) => {
      if (event === 'destroyed')
        listeners.add(listener)
    },
    removeListener: (event: string, listener: () => void) => {
      if (event === 'destroyed')
        listeners.delete(listener)
    },
    listenerCount: () => listeners.size,
    emitDestroyed: () => {
      for (const listener of [...listeners])
        listener()
      listeners.clear()
    },
  }
  return sender as unknown as FakeSender
}

function codedError(message: string, code: number): Error & { code: number } {
  const error = new Error(message) as Error & { code: number }
  error.code = code
  return error
}

beforeEach(() => {
  clientMock.instances = []
  clientMock.connectImpl = null
  clientMock.subscribeImpl = null
  clientMock.unsubscribeImpl = null
  clientMock.sendImpl = null
  clientMock.historyImpl = null
  authMock.credentialsImpl = null
  authMock.profileImpl = null
  authMock.credentials = { accid: 'acc-me', token: 'im-token' }
  authMock.generation = 0
  authMock.permissions = { 222: { cdTime: 0 } }
  sendMock.calls = []
  expireAuthMock.mockClear()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  // 会话表是模块级单例：每个用例后清空，防止订阅漏到下一个用例
  cleanupRoomQChatSessions()
})

describe('pocket-room-qchat / 进房订阅', () => {
  it('首进房间：建会话、连接、订阅频道', async () => {
    const sender = fakeSender()

    expect(await handleRoomQChatEnter('111', '222', sender)).toEqual({ ok: true })

    expect(clientMock.instances).toHaveLength(1)
    expect(clientMock.instances[0].connectCalls).toBe(1)
    expect(clientMock.instances[0].subscribeCalls).toEqual([{ serverId: '111', channelId: '222', preferVisitor: false }])
    // 建连用内置常量 appKey（后端不下发）
    expect(clientMock.instances[0].options.appKey).toBe('fixed-app-key')
    // 连接过程的状态事件送到订阅窗口
    expect(sendMock.calls.some(([, channel]) => channel === 'pocketRoomBatch')).toBe(true)
  })

  it('同房重进（同房重选 / 多窗口）：不重复连接与订阅，只补订阅者', async () => {
    const first = fakeSender()
    await handleRoomQChatEnter('111', '222', first)
    const second = fakeSender()

    expect(await handleRoomQChatEnter('111', '222', second)).toEqual({ ok: true })

    expect(clientMock.instances).toHaveLength(1)
    expect(clientMock.instances[0].connectCalls).toBe(1)
    expect(clientMock.instances[0].subscribeCalls).toHaveLength(1)
  })

  it('preferVisitor：本地关注 / 临时房间把访客优先传给客户端', async () => {
    const sender = fakeSender()

    expect(await handleRoomQChatEnter('111', '222', sender, false, true)).toEqual({ ok: true })

    expect(clientMock.instances[0].subscribeCalls).toEqual([
      { serverId: '111', channelId: '222', preferVisitor: true },
    ])
  })

  it('forceReconnect：销毁旧会话（含旧频道与订阅）并重建新会话', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)
    expect(clientMock.instances).toHaveLength(1)

    const result = await handleRoomQChatEnter('333', '444', sender, true)

    expect(result).toEqual({ ok: true })
    // 旧客户端被销毁，新建了第二个客户端并重新订阅目标频道
    expect(clientMock.instances[0].destroyCalls).toBe(1)
    expect(clientMock.instances).toHaveLength(2)
    expect(clientMock.instances[1].connectCalls).toBe(1)
    expect(clientMock.instances[1].subscribeCalls).toEqual([{ serverId: '333', channelId: '444', preferVisitor: false }])
    // 旧订阅者 destroyed 钩子已摘除，新订阅只挂一个
    expect(sender.listenerCount()).toBe(1)
  })

  it('连接失败：摘除本次登记，不留幽灵订阅（再进会重新走订阅）', async () => {
    clientMock.connectImpl = async () => {
      throw new Error('连接超时')
    }
    const sender = fakeSender()

    const result = await handleRoomQChatEnter('111', '222', sender)

    expect(result.ok).toBe(false)
    expect(result.message).toBe('连接超时')
    // 空频道会话连同连接一并销毁
    expect(clientMock.instances[0].destroyCalls).toBe(1)

    // 恢复连接后再进同一频道：订阅必须重新发生（幽灵订阅会让它跳过）
    clientMock.connectImpl = null
    expect((await handleRoomQChatEnter('111', '222', fakeSender())).ok).toBe(true)
    expect(clientMock.instances.at(-1)!.subscribeCalls).toEqual([{ serverId: '111', channelId: '222', preferVisitor: false }])
  })

  it('凭据失效：不进协议层，如实返回原因', async () => {
    authMock.credentialsImpl = async () => {
      throw new Error('IM 凭据已失效')
    }

    const result = await handleRoomQChatEnter('111', '222', fakeSender())

    expect(result.ok).toBe(false)
    expect(result.message).toBe('IM 凭据已失效')
    expect(clientMock.instances).toHaveLength(0)
  })

  it('建连返回认证错误：清凭证并按登录过期提示', async () => {
    clientMock.connectImpl = async () => {
      throw codedError('NIM 登录失败（302）', 302)
    }

    const result = await handleRoomQChatEnter('111', '222', fakeSender())

    expect(result).toEqual({ ok: false, message: '登录已过期，请重新登录口袋48账号' })
    expect(expireAuthMock).toHaveBeenCalledTimes(1)
    expect(clientMock.instances[0].destroyCalls).toBe(1)
  })

  it('频道订阅 403：只回订阅失败，不把用户踢下线', async () => {
    clientMock.subscribeImpl = async () => {
      throw codedError('订阅房间频道被拒（403）', 403)
    }
    const sender = fakeSender()

    const result = await handleRoomQChatEnter('111', '222', sender)

    expect(result).toEqual({ ok: false, message: '订阅房间频道被拒（403）' })
    expect(expireAuthMock).not.toHaveBeenCalled()
    expect(sender.listenerCount()).toBe(0)
    expect(clientMock.instances[0].destroyCalls).toBe(1)
  })

  it('等凭据期间切号：丢弃旧凭据，不创建会话', async () => {
    let releaseCredentials!: () => void
    authMock.credentialsImpl = () => new Promise((resolve) => {
      releaseCredentials = () => resolve(authMock.credentials)
    })
    const pending = handleRoomQChatEnter('111', '222', fakeSender())
    await vi.waitFor(() => expect(releaseCredentials).toBeTypeOf('function'))

    authMock.generation += 1
    releaseCredentials()
    const result = await pending

    expect(result.ok).toBe(false)
    expect(clientMock.instances).toHaveLength(0)
  })

  it('建连在途切号重置：迟到 connect 不再订阅、不返回 ok、不清新凭证', async () => {
    let releaseConnect!: () => void
    clientMock.connectImpl = () => new Promise<void>((resolve) => {
      releaseConnect = resolve
    })
    const sender = fakeSender()
    const pending = handleRoomQChatEnter('111', '222', sender)
    await vi.waitFor(() => expect(releaseConnect).toBeTypeOf('function'))

    resetRoomQChatSessions()
    authMock.generation += 1
    releaseConnect()
    const result = await pending

    expect(result.ok).toBe(false)
    expect(clientMock.instances[0].subscribeCalls).toHaveLength(0)
    expect(expireAuthMock).not.toHaveBeenCalled()
    expect(sender.listenerCount()).toBe(0)
  })

  it('旧会话迟到的致命认证错误：不清除当前账号凭证', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)
    const staleFatal = clientMock.instances[0].options.onFatalAuthError as () => void

    resetRoomQChatSessions()
    expireAuthMock.mockClear()
    staleFatal()

    expect(expireAuthMock).not.toHaveBeenCalled()
  })
})

describe('pocket-room-qchat / QChat 历史读取', () => {
  const rawMessage = (time: number, msgIdServer: string) => ({
    serverId: '111',
    channelId: '222',
    fromAccount: 'acc-1',
    fromClientType: 0,
    fromNick: '成员甲',
    time,
    type: 0,
    body: `消息 ${msgIdServer}`,
    attachment: '',
    ext: '',
    msgIdClient: `client-${msgIdServer}`,
    msgIdServer,
  })

  it('建连和订阅期间只允许收状态，禁止提前读取、发言或接收实时内容', async () => {
    const connect = Promise.withResolvers<void>()
    const subscribe = Promise.withResolvers<void>()
    clientMock.connectImpl = () => connect.promise
    clientMock.subscribeImpl = () => subscribe.promise
    const sender = fakeSender()
    const entering = handleRoomQChatEnter('111', '222', sender)
    await vi.advanceTimersByTimeAsync(0)
    const client = clientMock.instances[0]
    const push = client.options.onMessage as (message: unknown) => void
    await expect(readRoomQChatHistory('111', '222', sender)).rejects.toThrow('尚未订阅')
    connect.resolve()
    await vi.advanceTimersByTimeAsync(0)
    await expect(readRoomQChatHistory('111', '222', sender)).rejects.toThrow('尚未订阅')
    await expect(sendRoomMessage('111', '222', sender, '测试')).rejects.toThrow('连接已失效')
    push(rawMessage(1000, '1'))
    await vi.advanceTimersByTimeAsync(0)
    expect(client.historyCalls).toHaveLength(0)
    expect(client.sendCalls).toHaveLength(0)
    expect(sendMock.calls).not.toContainEqual([sender, 'pocketRoomBatch', expect.objectContaining({ kind: 'message' })])
    subscribe.resolve()
    await entering
  })

  it('同一窗口退房重进也不得收到上一轮订阅的历史回包', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)
    await handleRoomQChatEnter('111', '222', fakeSender())
    const history = Promise.withResolvers<[]>()
    clientMock.historyImpl = () => history.promise
    const pending = readRoomQChatHistory('111', '222', sender)
    await handleRoomQChatLeave('111', '222', sender)
    await handleRoomQChatEnter('111', '222', sender)

    history.resolve([])
    await expect(pending).rejects.toThrow('房间连接已变更')
  })

  it('未订阅频道（含别的窗口订阅了同频道）：拒绝读取，不绕过订阅登记', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)
    const otherWindow = fakeSender()

    await expect(readRoomQChatHistory('111', '222', otherWindow)).rejects.toThrow('房间历史尚未订阅')
    await expect(readRoomQChatHistory('111', '333', sender)).rejects.toThrow('房间历史尚未订阅')
  })

  it('最新一页：走 24/16 查询参数，满页按最旧一条生成原始时间游标', async () => {
    vi.setSystemTime(new Date('2026-12-26T08:00:00.000Z'))
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)
    const rows = [
      rawMessage(1728000002000, '300'),
      rawMessage(1728000001000, '200'),
      rawMessage(1728000001000, '199'),
    ]
    clientMock.historyImpl = async () => rows

    const page = await readRoomQChatHistory('111', '222', sender, null, 3)

    expect(clientMock.instances[0].historyCalls).toEqual([{
      serverId: '111',
      channelId: '222',
      beginTime: 0,
      endTime: Date.now(),
      limit: 3,
      reverse: false,
    }])
    expect(page.messages).toEqual(rows)
    expect(page.nextCursor).toEqual({ time: 1728000001000, excludeMsgId: '199' })
  })

  it('带游标读更早一页：endTime / excludeMsgId 原样下发；不足一页即到底', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)
    clientMock.historyImpl = async () => [rawMessage(1728000000000, '150')]

    const page = await readRoomQChatHistory('111', '222', sender, { time: 1728000001000, excludeMsgId: '199' }, 100)

    expect(clientMock.instances[0].historyCalls[0]).toMatchObject({
      endTime: 1728000001000,
      excludeMsgId: '199',
      limit: 100,
      beginTime: 0,
      reverse: false,
    })
    expect(page.nextCursor).toBeNull()
  })

  it('游标和条数非法：在访问协议层前拒绝', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)

    await expect(readRoomQChatHistory('111', '222', sender, { time: 0, excludeMsgId: '199' })).rejects.toThrow('历史消息游标无效')
    await expect(readRoomQChatHistory('111', '222', sender, { time: 1728000001000, excludeMsgId: '' })).rejects.toThrow('历史消息游标无效')
    await expect(readRoomQChatHistory('111', '222', sender, null, 101)).rejects.toThrow('历史消息条数无效')
    expect(clientMock.instances[0].historyCalls).toEqual([])
  })
})

describe('pocket-room-qchat / 退订与销毁', () => {
  it('最后订阅者退订：退频道、断连接、会话表清空（再发送即拒绝）', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)

    await handleRoomQChatLeave('111', '222', sender)

    expect(clientMock.instances[0].unsubscribeCalls).toEqual([{ serverId: '111', channelId: '222' }])
    expect(clientMock.instances[0].destroyCalls).toBe(1)
    await expect(sendRoomMessage('111', '222', sender, '在吗')).rejects.toThrow('房间连接已失效，请重新进入房间')
  })

  it('多窗口同频道：一个窗口退订不断连，订阅仍在', async () => {
    const first = fakeSender()
    const second = fakeSender()
    await handleRoomQChatEnter('111', '222', first)
    await handleRoomQChatEnter('111', '222', second)

    await handleRoomQChatLeave('111', '222', first)

    expect(clientMock.instances[0].unsubscribeCalls).toHaveLength(0)
    expect(clientMock.instances[0].destroyCalls).toBe(0)
  })

  it('退订请求不响应时 leave 也立即返回，不阻塞后续切房', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)
    await handleRoomQChatEnter('333', '444', sender)
    // 模拟服务端不回应退订：unsubscribe 永远挂起
    clientMock.unsubscribeImpl = () => new Promise(() => {})

    await expect(handleRoomQChatLeave('111', '222', sender)).resolves.toBeUndefined()
    // 还有另一个频道订阅，连接不能销毁
    expect(clientMock.instances[0].destroyCalls).toBe(0)

    // 最后一个频道退订：同样立即返回，并立刻销毁会话
    await expect(handleRoomQChatLeave('333', '444', sender)).resolves.toBeUndefined()
    expect(clientMock.instances[0].destroyCalls).toBe(1)
  })

  it('登录态变更：广播 disconnected 后销毁全部会话', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)

    resetRoomQChatSessions()

    const statusBatches = sendMock.calls
      .filter(([, channel]) => channel === 'pocketRoomBatch')
      .map(([, , batch]) => batch as { kind: string, status?: string })
    expect(statusBatches.some(item => item.kind === 'status' && item.status === 'disconnected')).toBe(true)
    expect(clientMock.instances[0].destroyCalls).toBe(1)
  })
})

describe('pocket-room-qchat / 订阅簿记', () => {
  it('切房来回：destroyed 钩子随退订摘除，不随进出次数累积', async () => {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)
    expect(sender.listenerCount()).toBe(1)

    await handleRoomQChatLeave('111', '222', sender)
    expect(sender.listenerCount()).toBe(0)

    await handleRoomQChatEnter('333', '444', sender)
    expect(sender.listenerCount()).toBe(1)
    await handleRoomQChatLeave('333', '444', sender)

    await handleRoomQChatEnter('111', '222', sender)
    // 三次登记、两次摘除后仍是 1：累积会让窗口关闭前就撞上监听上限告警
    expect(sender.listenerCount()).toBe(1)
  })

  it('进房失败：本次登记的钩子一并摘除', async () => {
    clientMock.connectImpl = async () => {
      throw new Error('连接超时')
    }
    const sender = fakeSender()

    await handleRoomQChatEnter('111', '222', sender)

    expect(sender.listenerCount()).toBe(0)
  })

  it('多窗口：已有频道连不上时，失败窗口不留在订阅表（收不到推送）', async () => {
    const first = fakeSender()
    await handleRoomQChatEnter('111', '222', first)
    clientMock.instances[0].connected = false
    clientMock.connectImpl = async () => {
      throw new Error('重连失败')
    }
    const second = fakeSender()

    expect((await handleRoomQChatEnter('111', '222', second)).ok).toBe(false)
    expect(second.listenerCount()).toBe(0)

    // 模拟原连接恢复，新窗口先前失败的登记不得复活。
    clientMock.instances[0].connected = true
    sendMock.calls = []
    const onMessage = clientMock.instances[0].options.onMessage as (message: unknown) => void
    onMessage({ serverId: '111', channelId: '222' })
    await vi.advanceTimersByTimeAsync(0)
    expect(sendMock.calls.filter(([target]) => target === second)).toHaveLength(0)
    expect(sendMock.calls.filter(([target]) => target === first)).toHaveLength(1)
  })

  it('订阅失败：连接已建立也要回收（不留占着账号在线态的空转连接）', async () => {
    // 连接已通时空转连接会把手机端顶下线
    let connectedWhenSubscribing = false
    clientMock.subscribeImpl = async () => {
      connectedWhenSubscribing = clientMock.instances[0].connected
      throw new Error('订阅被拒')
    }
    const sender = fakeSender()

    expect((await handleRoomQChatEnter('111', '222', sender)).ok).toBe(false)
    expect(connectedWhenSubscribing).toBe(true)
    expect(clientMock.instances[0].destroyCalls).toBe(1)
    await expect(sendRoomMessage('111', '222', sender, '在吗')).rejects.toThrow('房间连接已失效，请重新进入房间')
  })

  it('建连途中的错误不推 disconnected（状态留在 connecting）', async () => {
    clientMock.connectImpl = async () => {
      const onError = clientMock.instances[0].options.onError as (error: Error) => void
      onError(new Error('握手异常'))
      throw new Error('握手异常')
    }
    const sender = fakeSender()

    await handleRoomQChatEnter('111', '222', sender)

    const statuses = sendMock.calls
      .filter(([, channel]) => channel === 'pocketRoomBatch')
      .map(([, , batch]) => (batch as { status?: string }).status)
    expect(statuses).toContain('connecting')
    expect(statuses).not.toContain('disconnected')
  })
})

describe('pocket-room-qchat / 发送', () => {
  async function enter() {
    const sender = fakeSender()
    await handleRoomQChatEnter('111', '222', sender)
    return sender
  }

  it('同频道的只读窗口与未订阅窗口不能借用普通窗口权限', async () => {
    const sender = await enter()
    const preview = fakeSender()
    await handleRoomQChatEnter('111', '222', preview, false, false, true)
    sendMock.calls = []
    const client = clientMock.instances[0]
    const push = client.options.onMessage as (message: unknown) => void
    push({ serverId: '111', channelId: '222' })
    await vi.advanceTimersByTimeAsync(0)
    expect(sendMock.calls.map(([recipient]) => recipient)).toEqual([sender])
    expect(() => assertRoomWriteAllowed(preview, '222')).toThrow('只读')
    expect(() => assertRoomWriteAllowed(sender, '222')).not.toThrow()
    await expect(sendRoomMessage('111', '222', preview, '测试')).rejects.toThrow('只读')
    await expect(sendRoomMessage('111', '222', fakeSender(), '测试')).rejects.toThrow('连接已失效')
    expect(client.sendCalls).toHaveLength(0)
    await handleRoomQChatEnter('111', '222', preview)
    expect(preview.listenerCount()).toBe(1)
    expect(client.subscribeCalls).toHaveLength(1)
    expect(() => assertRoomWriteAllowed(preview, '222')).not.toThrow()
  })

  it('权限查询异常只通知普通订阅窗口需要同步，不转发消息内容', async () => {
    const sender = await enter()
    await handleRoomQChatEnter('111', '222', fakeSender(), false, false, true)
    const push = clientMock.instances[0].options.onMessage as (message: unknown) => void
    sendMock.calls = []
    authMock.permissions['222'] = new Error('请求超时')
    push({ serverId: '111', channelId: '222', body: 'test' })
    await vi.advanceTimersByTimeAsync(0)
    expect(sendMock.calls).toEqual([[sender, 'pocketRoomBatch', { kind: 'sync-needed', serverId: '111', channelId: '222' }]])
  })

  it('即使窗口声称是普通订阅，权限未知或归属错误也不能收实时消息或发言', async () => {
    const sender = await enter()
    const client = clientMock.instances[0]
    const push = client.options.onMessage as (message: unknown) => void
    sendMock.calls = []
    authMock.permissions = {}
    push({ serverId: '111', channelId: '222' })
    await expect(sendRoomMessage('111', '222', sender, '测试')).rejects.toThrow('无法确认')
    authMock.permissions['222'] = { cdTime: 0, serverId: 'other' }
    push({ serverId: '111', channelId: '222' })
    await expect(sendRoomMessage('111', '222', sender, '测试')).rejects.toThrow('无法确认')
    authMock.permissions['222'] = new Error('无法进入', { cause: { kind: 'contribution' } })
    push({ serverId: '111', channelId: '222' })
    await vi.advanceTimersByTimeAsync(0)
    expect(sendMock.calls).toEqual([])
    authMock.permissions['222'] = { cdTime: 0, sendText: false }
    await expect(sendRoomMessage('111', '222', sender, '测试')).rejects.toThrow('禁止发言')
    expect(client.sendCalls).toHaveLength(0)
  })

  it('等待权限或资料时切到只读，迟到的推送和发送都作废', async () => {
    const sender = await enter()
    const client = clientMock.instances[0]
    const profile = Promise.withResolvers<typeof authMock.profile>()
    authMock.profileImpl = () => profile.promise
    const pending = sendRoomMessage('111', '222', sender, '测试')
    await vi.advanceTimersByTimeAsync(0)
    sendMock.calls = []
    const push = client.options.onMessage as (message: unknown) => void
    push({ serverId: '111', channelId: '222' })
    await handleRoomQChatEnter('111', '222', sender, false, false, true)
    profile.resolve(authMock.profile)
    await expect(pending).rejects.toThrow('房间连接已变更')
    expect(sendMock.calls).toEqual([])
    expect(client.sendCalls).toHaveLength(0)
  })

  it('文本发送：回显由发送入参与 ACK 合成（ACK 只回 ID 与时刻）', async () => {
    const sender = await enter()

    const result = await sendRoomMessage('111', '222', sender, '大家晚安')

    expect(result.msgIdClient).toBe('ack-client-1')
    expect(result.message).toMatchObject({
      serverId: '111',
      channelId: '222',
      fromAccount: 'acc-me',
      fromNick: '我',
      type: 0,
      body: '大家晚安',
      attachment: '',
      msgIdClient: result.msgIdClient,
      msgIdServer: 'ack-server-1',
      time: 1728000009,
    })
    // ext 是真实构造的发言者快照，不是空壳
    expect(JSON.parse(result.message.ext).user).toMatchObject({ userId: 999, nickName: '我' })
    // 入参：type=text、正文在 body、msgIdClient 为 32 位 hex
    expect(clientMock.instances[0].sendCalls[0]).toMatchObject({
      type: 'text',
      body: '大家晚安',
      msgIdClient: expect.stringMatching(/^[0-9a-f]{32}$/),
    })
  })

  it('等待发言资料期间账号重置：旧会话不再发送消息', async () => {
    const sender = await enter()
    let release!: () => void
    authMock.profileImpl = () => new Promise((resolve) => {
      release = () => resolve(authMock.profile)
    })
    const pending = sendRoomMessage('111', '222', sender, '切号')
    expect(release).toBeTypeOf('function')

    resetRoomQChatSessions()
    release()
    await expect(pending).rejects.toThrow('登录状态已变更，请重新进入房间')
    expect(clientMock.instances[0].sendCalls).toHaveLength(0)
  })

  it('回复发送：回显 type=100、附件带 replyInfo', async () => {
    const sender = await enter()

    const result = await sendRoomMessage('111', '222', sender, '不客气～', {
      msgIdClient: 'orig-1',
      senderName: '成员甲',
      text: '谢谢应援',
    })

    expect(result.message.type).toBe(100)
    expect(JSON.parse(result.message.attachment)).toMatchObject({
      messageType: 'REPLY',
      replyInfo: { replyMessageId: 'orig-1', replyName: '成员甲', text: '不客气～' },
    })
  })

  it('冷却 1.5s 内拒发；到点放行', async () => {
    const sender = await enter()
    await sendRoomMessage('111', '222', sender, '第一条')

    await vi.advanceTimersByTimeAsync(1400)
    await expect(sendRoomMessage('111', '222', sender, '太快')).rejects.toThrow('发送太快，请')

    await vi.advanceTimersByTimeAsync(200)
    await expect(sendRoomMessage('111', '222', sender, '第二条')).resolves.toMatchObject({ msgIdServer: 'ack-server-1' })
  })

  it('服务端 cdTime 才是真实窗口：1.5s 后仍拒发，满 10s 才放行', async () => {
    // 实测：常规房间 userFunction.cdTime=10，只按本地 1.5s 放行等于把拒绝留给服务端
    authMock.permissions['222'] = { cdTime: 10 }
    const sender = await enter()
    await sendRoomMessage('111', '222', sender, '第一条')

    await vi.advanceTimersByTimeAsync(2000)
    await expect(sendRoomMessage('111', '222', sender, '太快')).rejects.toThrow('发送太快，请 8 秒后再试')

    await vi.advanceTimersByTimeAsync(8100)
    await expect(sendRoomMessage('111', '222', sender, '第二条')).resolves.toMatchObject({ msgIdServer: 'ack-server-1' })
  })

  it('发送失败：冷却清零（网络抖动不该让用户干等 1.5s）', async () => {
    const sender = await enter()
    clientMock.sendImpl = async () => {
      throw new Error('发送被拒')
    }

    await expect(sendRoomMessage('111', '222', sender, '失败一条')).rejects.toThrow('发送被拒')

    clientMock.sendImpl = null
    await expect(sendRoomMessage('111', '222', sender, '重发')).resolves.toBeTruthy()
  })

  it('未订阅的频道：拒绝发送（防切房后发到旧频道）', async () => {
    await expect(sendRoomMessage('999', '888', fakeSender(), '在吗')).rejects.toThrow('房间连接已失效，请重新进入房间')
  })
})

describe('pocket-room-qchat / 广播去重与并发订阅', () => {
  it('切房双订窗口期内，同一窗口只收到一次状态事件且消息按频道隔离', async () => {
    const winA = fakeSender()
    const winB = fakeSender()
    await handleRoomQChatEnter('111', '222', winA)
    await handleRoomQChatEnter('111', '333', winA)
    await handleRoomQChatEnter('111', '333', winB)

    sendMock.calls.length = 0
    const instance = clientMock.instances[0]
    ;(instance.options.onReconnecting as ((attempt: number) => void))(1)

    // winA 同时在两个频道下，去重后只推一次；winB 同样一次
    expect(sendMock.calls.filter(call => call[0] === winA)).toHaveLength(1)
    expect(sendMock.calls.filter(call => call[0] === winB)).toHaveLength(1)

    sendMock.calls.length = 0
    ;(instance.options.onMessage as ((msg: Record<string, unknown>) => void))({
      serverId: '111',
      channelId: '222',
      fromAccount: 'star',
      fromClientType: 0,
      fromNick: '成员',
      type: 0,
      body: '你好',
      attachment: '',
      ext: '',
      msgIdClient: 'c1',
      msgIdServer: 's1',
      time: 1728000010,
    })

    await vi.advanceTimersByTimeAsync(0)
    // 222 的消息不推给只订 333 的 winB
    expect(sendMock.calls.filter(call => call[0] === winA)).toHaveLength(1)
    expect(sendMock.calls.filter(call => call[0] === winB)).toHaveLength(0)
  })

  it('并发进入同一新频道时，后进者等待在途订阅完成后才返回 ok', async () => {
    const winA = fakeSender()
    const winB = fakeSender()
    let releaseSubscribe!: () => void
    clientMock.subscribeImpl = () => new Promise<void>((resolve) => {
      releaseSubscribe = resolve
    })

    const enterA = handleRoomQChatEnter('111', '222', winA)
    await vi.waitFor(() => expect(releaseSubscribe).toBeTypeOf('function'))

    let enterBDone = false
    const enterB = handleRoomQChatEnter('111', '222', winB).then((res) => {
      enterBDone = true
      return res
    })

    await vi.advanceTimersByTimeAsync(0)
    // 在途订阅未结束前，后进者不得提前返回 ok
    expect(enterBDone).toBe(false)

    releaseSubscribe()
    await expect(enterA).resolves.toEqual({ ok: true })
    await expect(enterB).resolves.toEqual({ ok: true })
    expect(enterBDone).toBe(true)
    expect(clientMock.instances[0].subscribeCalls).toHaveLength(1)
  })
})
