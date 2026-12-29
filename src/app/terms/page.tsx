import { TERMS_OF_SERVICE } from "@/lib/legal/documents";

import { LegalPage } from "../legal-page";

export const metadata = { title: TERMS_OF_SERVICE.title, description: TERMS_OF_SERVICE.sections[0].body };

export default function TermsPage() {
  return <LegalPage document={TERMS_OF_SERVICE} />;
}
