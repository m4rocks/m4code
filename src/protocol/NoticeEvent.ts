// The protocol types: edited by hand, shared by the host and the client.
import type { NoticeKind } from "./NoticeKind";

export type NoticeEvent = { kind: NoticeKind, active: boolean, };
