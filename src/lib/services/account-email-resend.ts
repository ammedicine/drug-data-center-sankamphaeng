import { Resend } from "resend";

import type { AccountEmailMessage } from "./account-email";

export type AccountEmailDeliveryErrorCode = "CONFIGURATION" | "PROVIDER_UNAVAILABLE";

export class AccountEmailDeliveryError extends Error {
  constructor(public readonly code: AccountEmailDeliveryErrorCode) {
    super(
      code === "CONFIGURATION"
        ? "Account email configuration is unavailable"
        : "Account email provider is unavailable",
    );
    this.name = "AccountEmailDeliveryError";
  }
}

interface ResendSendResult {
  data: { id: string } | null;
  error: { name: string; message: string } | null;
}

export interface ResendEmailClient {
  emails: {
    send(message: AccountEmailMessage): Promise<ResendSendResult>;
  };
}

export async function sendAccountEmailWithResend(
  message: AccountEmailMessage,
  config: { apiKey: string },
  providedClient?: ResendEmailClient,
): Promise<{ messageId: string }> {
  const client =
    providedClient ?? (new Resend(config.apiKey) as unknown as ResendEmailClient);

  try {
    const result = await client.emails.send(message);
    if (result.error || !result.data?.id) {
      throw new AccountEmailDeliveryError("PROVIDER_UNAVAILABLE");
    }
    return { messageId: result.data.id };
  } catch (error) {
    if (error instanceof AccountEmailDeliveryError) throw error;
    throw new AccountEmailDeliveryError("PROVIDER_UNAVAILABLE");
  }
}
