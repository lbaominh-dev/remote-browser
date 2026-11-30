import { ANOMALY_TYPES } from '../../../shared/src/index.ts';
import type { AnomalyType, SnapshotResult } from '../../../shared/src/index.ts';

export interface DetectedAnomaly {
  type: AnomalyType;
  reason: string;
}

export class AccountAnomalyError extends Error {
  readonly anomalyType: AnomalyType;
  readonly reason: string;
  readonly url: string;

  constructor(anomalyType: AnomalyType, reason: string, url: string) {
    super(`Account anomaly detected (${anomalyType}): ${reason}`);
    this.name = 'AccountAnomalyError';
    this.anomalyType = anomalyType;
    this.reason = reason;
    this.url = url;
  }
}

const CHECKPOINT_URL_PATTERNS = [
  /\/checkpoint(\/|\?|$)/i,
  /\/two_step_verification(\/|\?|$)/i,
  /\/recover(\/|\?|$)/i,
];

const CHECKPOINT_TEXT_PATTERNS = [
  'your account has been locked',
  'confirm your identity',
  'we suspended your account',
  'account suspended',
  'tài khoản của bạn đã bị khóa',
  'xác nhận danh tính',
  'chúng tôi đã đình chỉ tài khoản',
  'kiểm tra bảo mật',
] as const;

const FEATURE_BLOCK_TEXT_PATTERNS = [
  "you're temporarily blocked",
  'temporarily blocked from using this feature',
  "you can't use this feature right now",
  'you are temporarily restricted',
  'bạn tạm thời bị chặn',
  'bạn hiện không thể sử dụng tính năng này',
  'tạm thời bị hạn chế',
] as const;

const LOGIN_URL_PATTERNS = [
  /\/login(\.php|\/|\?|$)/i,
  /\/r\.php(\?|$)/i,
];

const LOGIN_PRIMARY_TEXT_PATTERNS = [
  'log in to facebook',
  'log into facebook',
  'đăng nhập facebook',
  'đăng nhập vào facebook',
] as const;

const LOGIN_CUE_PATTERNS = [
  'forgotten password',
  'forgot password',
  'create new account',
  'password',
  'quên mật khẩu',
  'tạo tài khoản mới',
  'mật khẩu',
] as const;

export function detectAccountAnomaly(snapshot: SnapshotResult): DetectedAnomaly | null {
  const url = snapshot.url || '';
  const title = (snapshot.title || '').toLowerCase();
  const excerpt = (snapshot.bodyTextExcerpt || '').toLowerCase();
  const combinedText = `${title} ${excerpt}`;

  // 1. Facebook Checkpoint / Identity Verification / Account Lock
  for (const pattern of CHECKPOINT_URL_PATTERNS) {
    if (pattern.test(url)) {
      return {
        type: ANOMALY_TYPES.CHECKPOINT,
        reason: `Facebook checkpoint URL detected: ${url}`,
      };
    }
  }
  for (const phrase of CHECKPOINT_TEXT_PATTERNS) {
    if (combinedText.includes(phrase)) {
      return {
        type: ANOMALY_TYPES.CHECKPOINT,
        reason: `Facebook checkpoint/lock message detected ("${phrase}")`,
      };
    }
  }

  // 2. Temporary Feature Block / Action Restriction
  for (const phrase of FEATURE_BLOCK_TEXT_PATTERNS) {
    if (combinedText.includes(phrase)) {
      return {
        type: ANOMALY_TYPES.FEATURE_BLOCK,
        reason: `Facebook feature block detected ("${phrase}")`,
      };
    }
  }

  // 3. Session Expired / Login Wall
  for (const pattern of LOGIN_URL_PATTERNS) {
    if (pattern.test(url)) {
      return {
        type: ANOMALY_TYPES.LOGIN_WALL,
        reason: `Facebook login wall URL detected: ${url}`,
      };
    }
  }
  if (snapshot.posts.length === 0) {
    const matchedPrimary = LOGIN_PRIMARY_TEXT_PATTERNS.find((p) => combinedText.includes(p));
    const matchedCue = LOGIN_CUE_PATTERNS.find((p) => combinedText.includes(p));
    if (matchedPrimary && matchedCue) {
      return {
        type: ANOMALY_TYPES.LOGIN_WALL,
        reason: `Facebook login wall detected ("${matchedPrimary}")`,
      };
    }
  }

  return null;
}

export function assertNoAccountAnomaly(snapshot: SnapshotResult): void {
  const detected = detectAccountAnomaly(snapshot);
  if (detected) {
    throw new AccountAnomalyError(detected.type, detected.reason, snapshot.url);
  }
}
