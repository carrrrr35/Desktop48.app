import type { PocketAuthState } from '@preload/ipc-contract'
import { readStoredRaw, writeStoredJson } from './storage'

type SmallRoomHistoryPreviewAccount = Partial<Pick<PocketAuthState, 'accountId' | 'userId'>>

/**
 * 小房间 QChat 历史预览的本地授权状态。
 *
 * 默认不启用：未解锁小房间仍展示原始门禁。用户在暗号输入框里输入约定秘钥时，
 * 只在本机记住当前口袋账号已授权，并切入只读历史预览；不调用服务端暗号校验。
 * 该秘钥只是隐藏入口，不是服务端权限，不能当作访问控制或加密手段。
 */
export const SMALL_ROOM_HISTORY_PREVIEW_STORAGE_KEY = 'rooms:small-history-preview-accounts:v2'

/** 与暗号校验无关的本地预览入口秘钥（来自产品约定，硬编码在客户端） */
const SMALL_ROOM_HISTORY_PREVIEW_SECRET = '18951002'

/** 同一账号槽位可以切换关联用户。旧版记录缺少这一维信息，不能自动迁移。 */
export function smallRoomHistoryPreviewAccountKey(account: SmallRoomHistoryPreviewAccount): string {
  const userId = account.userId?.trim()
  return userId ? JSON.stringify([account.accountId?.trim() || '', userId]) : ''
}

/** 输入是否命中本机历史预览入口秘钥（首尾空白忽略） */
export function isSmallRoomHistoryPreviewSecret(input: string): boolean {
  return String(input).trim() === SMALL_ROOM_HISTORY_PREVIEW_SECRET
}

function readAuthorizedAccounts(): string[] {
  try {
    const raw = readStoredRaw(SMALL_ROOM_HISTORY_PREVIEW_STORAGE_KEY)
    if (!raw)
      return []
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed)
      ? [...new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0))]
      : []
  }
  catch {
    return []
  }
}

/** 当前口袋账号在本机是否已通过秘钥打开过历史预览 */
export function hasSmallRoomHistoryPreview(accountKey: string): boolean {
  return !!accountKey && readAuthorizedAccounts().includes(accountKey)
}

/** 记住当前账号已命中秘钥；只写本机 localStorage，不调用任何服务端接口 */
export function grantSmallRoomHistoryPreview(accountKey: string): void {
  if (!accountKey)
    return
  const accounts = readAuthorizedAccounts()
  if (accounts.includes(accountKey))
    return
  writeStoredJson(SMALL_ROOM_HISTORY_PREVIEW_STORAGE_KEY, [...accounts, accountKey])
}
