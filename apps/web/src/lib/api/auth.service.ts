import { API_BASE as API_BASE_URL } from "@/lib/api/base";
import {
  clearSession,
  clearSessionCookie,
  readSession,
  type MockSession,
} from "../mock/session";
import { ApiError, ERROR_CODES } from "./errors";

export interface DemoAccount {
  email: string;
  password: string;
  label: string;
  description: string;
}

export const SHOW_DEMO_ACCOUNTS = false;

// Password and demo-account login are disabled; authentication uses email one-time codes only.
export const DEMO_ACCOUNTS: DemoAccount[] = [];

export const authService = {
  async login(_email: string, _password: string): Promise<MockSession> {
    throw new ApiError(
      ERROR_CODES.UNAUTHORIZED,
      "Password login is disabled. Sign in with an email one-time code.",
      { status: 410 },
    );
  },

  async logout(): Promise<void> {
    const base = API_BASE_URL;
    await fetch(`${base}/api/auth/logout`, { method: "POST", credentials: "include" });
    clearSession();
    clearSessionCookie();
  },

  getSession(): MockSession | null {
    const session = readSession();
    if (!session) return null;
    return session;
  },
};
