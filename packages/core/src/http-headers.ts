import { type ValueOf } from "./const-enum";

/** Header names in the lower case Node reports and accepts. Use these instead of retyping the strings. */
export const HttpHeader = {
  Authorization: "authorization",
  ContentLength: "content-length",
  ContentType: "content-type",
  IdempotencyKey: "idempotency-key",
  RetryAfter: "retry-after",
  UserAgent: "user-agent",
  XApiKey: "x-api-key",
  XRequestId: "x-request-id",
  XPulsehookDeliveryAttempt: "x-pulsehook-delivery-attempt",
  XPulsehookEventId: "x-pulsehook-event-id",
  XPulsehookEventType: "x-pulsehook-event-type",
  XPulsehookProvider: "x-pulsehook-provider",
  XPulsehookSignature: "x-pulsehook-signature",
} as const;

export type HttpHeader = ValueOf<typeof HttpHeader>;

export const MediaType = {
  FormUrlencoded: "application/x-www-form-urlencoded",
  Json: "application/json",
  OctetStream: "application/octet-stream",
} as const;

export type MediaType = ValueOf<typeof MediaType>;
