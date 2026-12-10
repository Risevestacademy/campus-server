export enum ExceptionCode {
  InvalidArgument = 'INVALID_ARGUMENT',
  Unauthorized = 'UNAUTHORIZED',
  Forbidden = 'FORBIDDEN',
  NotFound = 'NOT_FOUND',
  Conflict = 'CONFLICT',
  /**
   * Which kind of conflict, for callers that have to act on it. All three are
   * 409, so the status alone cannot tell a caller whether to send someone back
   * through sign-in, close the flow, or ask an admin — only the code can.
   */
  InviteAlreadyAccepted = 'INVITE_ALREADY_ACCEPTED',
  InviteAlreadyDeclined = 'INVITE_ALREADY_DECLINED',
  InviteRevoked = 'INVITE_REVOKED',
  /**
   * The invite ran out of time. 403 like FORBIDDEN, but its own code so the
   * admin routes, where FORBIDDEN means "admin role required", can tell the
   * two apart without reading the message.
   */
  InviteExpired = 'INVITE_EXPIRED',
  SpaceAtCapacity = 'SPACE_AT_CAPACITY',
  /**
   * LiveKit records the whole room, which in a proximity space would capture
   * conversations between people who might not hear one another. Recording
   * there is refused rather than made to depend on where anyone stands.
   */
  RecordingNotSupportedInProximitySpace = 'RECORDING_NOT_SUPPORTED_IN_PROXIMITY_SPACE',
  InviteRequired = 'INVITE_REQUIRED',
  AccountSuspended = 'ACCOUNT_SUSPENDED',
  RateLimited = 'RATE_LIMITED',
  UploadTooLarge = 'UPLOAD_TOO_LARGE',
  UploadTypeNotAllowed = 'UPLOAD_TYPE_NOT_ALLOWED',
  /** The uploaded file is missing, or is not what its upload was signed for. */
  UploadMismatch = 'UPLOAD_MISMATCH',
  /** The file was there, and the caller may see where it was, but it is gone. */
  MediaGone = 'MEDIA_GONE',
  /**
   * The API is up and the request was sound, but something it depends on is
   * not there to answer: not configured on this deployment, or not reachable
   * just now. 503, so a caller knows trying again later is reasonable where
   * a 500 says nothing.
   *
   * Unlike every other 5xx, its message and details reach the caller as
   * written (see DomainExceptionFilter). So whoever raises it writes them
   * for the caller: what is unavailable and whether to wait, and never an
   * address, a key or anything else of this service's insides.
   */
  ServiceUnavailable = 'SERVICE_UNAVAILABLE',
  InternalError = 'INTERNAL_ERROR',
}

export function mapExceptionCodeToStatus(code: ExceptionCode): number {
  switch (code) {
    case ExceptionCode.InvalidArgument:
      return 400;
    case ExceptionCode.Unauthorized:
      return 401;
    case ExceptionCode.Forbidden:
    case ExceptionCode.InviteExpired:
    case ExceptionCode.InviteRequired:
    case ExceptionCode.AccountSuspended:
      return 403;
    case ExceptionCode.NotFound:
      return 404;
    case ExceptionCode.Conflict:
    case ExceptionCode.InviteAlreadyAccepted:
    case ExceptionCode.InviteAlreadyDeclined:
    case ExceptionCode.InviteRevoked:
    case ExceptionCode.SpaceAtCapacity:
    case ExceptionCode.RecordingNotSupportedInProximitySpace:
      return 409;
    case ExceptionCode.UploadTooLarge:
      return 413;
    case ExceptionCode.UploadTypeNotAllowed:
      return 415;
    case ExceptionCode.UploadMismatch:
      return 422;
    case ExceptionCode.MediaGone:
      return 410;
    case ExceptionCode.RateLimited:
      return 429;
    case ExceptionCode.ServiceUnavailable:
      return 503;
    case ExceptionCode.InternalError:
    default:
      return 500;
  }
}
