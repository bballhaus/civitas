// Change email, step 2: the link emailed to the new address lands here.
// Redeems the token, swaps the address, and tells the old address it
// happened. Works whether or not the browser is signed in.

import { NextResponse } from "next/server";
import { consumeAccountToken } from "@/db/queries/account-tokens";
import { getUserByEmail, getUserById, updateEmail } from "@/db/queries/users";
import { sendEmailChangedNotice } from "@/lib/email";
import { logSecurityEvent } from "@/lib/security-log";
import { recordEvent } from "@/lib/event-log";

function back(request: Request, result: string): NextResponse {
  return NextResponse.redirect(new URL(`/profile/v2?email_change=${result}#account`, request.url));
}

export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get("token") ?? "";

  const row = await consumeAccountToken(token, "email_change");
  if (!row?.newEmail) return back(request, "invalid");

  const user = await getUserById(row.userId);
  if (!user) return back(request, "invalid");

  // The address may have been claimed between the request and the click.
  if (await getUserByEmail(row.newEmail)) return back(request, "taken");

  const oldEmail = user.email;
  await updateEmail(user.id, row.newEmail);

  logSecurityEvent({ type: "email_changed", username: user.username });
  void recordEvent(user.username, "email_changed");
  // Best effort: the change already happened, so a failed notice must not
  // turn into an error page.
  void sendEmailChangedNotice(oldEmail, row.newEmail).catch(() => {});

  return back(request, "done");
}
