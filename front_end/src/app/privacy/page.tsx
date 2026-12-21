import type { Metadata } from "next";
import Link from "next/link";
import { LegalPage, LegalSection } from "@/components/LegalPage";
import { LEGAL_CONTACT_EMAIL } from "@/lib/legal";

export const metadata: Metadata = {
  title: "Privacy Policy | Civitas",
};

const list = "list-disc pl-5 space-y-1";

export default function PrivacyPage() {
  return (
    <LegalPage title="Privacy Policy">
      <p>
        Civitas helps contractors find government bids that fit their business. This page
        explains what we collect to do that, who helps us process it, and the control you
        have over it.
      </p>

      <LegalSection heading="What we collect">
        <ul className={list}>
          <li>
            <strong>Account details.</strong> Your username, email address and password. We
            store only a one-way hash of the password, never the password itself.
          </li>
          <li>
            <strong>Company profile.</strong> What you tell us about your business: name,
            specialties, capabilities, NAICS codes, licenses, certifications, work areas,
            contract size and agencies you have worked with.
          </li>
          <li>
            <strong>Documents you upload.</strong> Past contracts and similar files, plus the
            details we extract from them to fill in your profile.
          </li>
          <li>
            <strong>Your activity in Civitas.</strong> Bids you view, save or mark with a
            status, feedback you give on matches, tasks, and proposals or plans you generate.
          </li>
          <li>
            <strong>Technical data.</strong> Your IP address and sign-in events, which we use
            to limit abuse and keep accounts secure, and usage events such as which steps of
            onboarding you complete.
          </li>
        </ul>
      </LegalSection>

      <LegalSection heading="How we use it">
        <ul className={list}>
          <li>To score bids against your profile and explain why each one matches.</li>
          <li>To draft proposals and plans when you ask for them.</li>
          <li>
            To email you: account messages such as verification and password resets, and the
            daily roundup if you turn it on.
          </li>
          <li>To secure the service, fix problems and understand how it is used.</li>
        </ul>
        <p>We do not sell your information, and we do not show ads.</p>
      </LegalSection>

      <LegalSection heading="Who processes it for us">
        <p>
          We rely on a small number of service providers. They receive only what they need to
          do their part:
        </p>
        <ul className={list}>
          <li>
            <strong>Amazon Web Services</strong> stores our database and your uploaded files.
          </li>
          <li>
            <strong>Vercel</strong> hosts the website.
          </li>
          <li>
            <strong>Anthropic and Voyage AI</strong> provide the AI models that read your
            documents and profile text, compare them with bids, and draft proposals.
          </li>
          <li>
            <strong>Resend</strong> delivers our emails.
          </li>
        </ul>
        <p>
          We may also disclose information when the law requires it, or to protect the
          safety and security of Civitas and its users.
        </p>
      </LegalSection>

      <LegalSection heading="Cookies">
        <p>
          We set one cookie, which keeps you signed in for up to seven days. We do not use
          advertising cookies or third-party analytics trackers.
        </p>
      </LegalSection>

      <LegalSection heading="Your choices">
        <p>
          You can do the following yourself, at any time, from the Account section of your{" "}
          <Link href="/profile/v2#account" className="text-[#3C89C6] font-semibold hover:underline">
            profile
          </Link>
          :
        </p>
        <ul className={list}>
          <li>Edit your profile, or change your email or password.</li>
          <li>Download a copy of your data.</li>
          <li>Sign out of every device.</li>
          <li>Delete your account.</li>
        </ul>
        <p>
          You can stop the daily roundup from your profile or from the unsubscribe link in
          any roundup email.
        </p>
      </LegalSection>

      <LegalSection heading="How long we keep it">
        <p>
          We keep your information for as long as you have an account. When you delete your
          account we delete your profile, your uploaded documents and your activity. Security
          logs and usage records that were already written may remain for a limited time, and
          backups are overwritten on their normal schedule.
        </p>
      </LegalSection>

      <LegalSection heading="Changes and contact">
        <p>
          If we change this policy in a way that matters, we will update the date above and
          tell you by email or in the app. Questions go to{" "}
          <a
            href={`mailto:${LEGAL_CONTACT_EMAIL}`}
            className="text-[#3C89C6] font-semibold hover:underline"
          >
            {LEGAL_CONTACT_EMAIL}
          </a>
          .
        </p>
      </LegalSection>
    </LegalPage>
  );
}
