"use client";
import { createAuthClient } from "better-auth/react";
import { usernameClient } from "better-auth/client/plugins";
import { passkeyClient } from "@better-auth/passkey/client";

/** Browser-side auth client. Same-origin; never import server auth from client code. */
export const authClient = createAuthClient({
  plugins: [usernameClient(), passkeyClient()],
});

export const { useSession, signOut } = authClient;

export const SIGN_OUT_NOTICE_KEY = "vh:confirmed-sign-out";

/** A failed request can resolve with an SDK error or reject on a network interruption. */
export async function confirmSignOut(): Promise<boolean> {
  try {
    const response = await authClient.signOut();
    if (response.error) return false;
  } catch {
    return false;
  }
  try {
    window.localStorage.setItem(SIGN_OUT_NOTICE_KEY, String(Date.now()));
  } catch {
    // Tabs still check the server when brought to the foreground.
  }
  return true;
}
