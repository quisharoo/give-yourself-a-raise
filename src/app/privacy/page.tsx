import { PRIVACY_POLICY } from "@/lib/legal/documents";

import { LegalPage } from "../legal-page";

export const metadata = { title: PRIVACY_POLICY.title, description: PRIVACY_POLICY.sections[0].body };

export default function PrivacyPage() {
  return <LegalPage document={PRIVACY_POLICY} />;
}
