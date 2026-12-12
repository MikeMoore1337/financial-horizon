import type { PaymentMethod } from '../../types/finance';
export const MAX_CLOUD_PAYMENT_BYTES: number;
export const MAX_PAYMENT_COMMAND_BYTES: number;
export function validateCloudPaymentMethods(methods: unknown): PaymentMethod[];
export function validateObligationPaymentMethods(data: Record<string, unknown>): PaymentMethod[];
