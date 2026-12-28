import { Badge, type BadgeProps } from "@/components/ui/badge";
import { CircuitBreakerState, DeliveryOutcome, EventStatus, TenantStatus } from "@/lib/constants";

const VARIANTS: Record<string, BadgeProps["variant"]> = {
  [DeliveryOutcome.Success]: "success",
  [EventStatus.Delivered]: "success",
  [TenantStatus.Active]: "success",
  [CircuitBreakerState.Closed]: "success",
  [EventStatus.Queued]: "secondary",
  [EventStatus.Received]: "secondary",
  [EventStatus.Delivering]: "secondary",
  [CircuitBreakerState.HalfOpen]: "warning",
  [DeliveryOutcome.RetryableFailure]: "warning",
  [DeliveryOutcome.Timeout]: "warning",
  [DeliveryOutcome.PermanentFailure]: "destructive",
  [DeliveryOutcome.SsrfBlocked]: "destructive",
  [EventStatus.DeadLettered]: "destructive",
  [EventStatus.Failed]: "destructive",
  [CircuitBreakerState.Open]: "destructive",
  [TenantStatus.Suspended]: "destructive",
};

export function StatusBadge({ value }: { value: string }) {
  return <Badge variant={VARIANTS[value] ?? "outline"}>{value.replace(/_/g, " ")}</Badge>;
}
