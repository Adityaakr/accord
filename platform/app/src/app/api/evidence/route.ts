// POST /api/evidence: a release 8 Sealed Table run's evidence file (`accord.evidence.v1`), signed by the job's key,
// kept by its sha256 (server/evidence.ts has the checks and the status codes). The job posts from its enclave, not a
// browser: no cookies, no CORS. The release keys are read once and cached (DECISIONS.md section 39's RPC budget).
import { accord, factories } from "@/server/accord";
import { ReleaseKeys, postEvidence, sealedTableKeys } from "@/server/evidence";
import { evidenceFiles } from "@/server/store";

export const dynamic = "force-dynamic";

const keys = new ReleaseKeys(() => sealedTableKeys(factories(), (f, v) => accord().onFactory(f).release(v)));

export async function POST(req: Request) {
  return postEvidence(req, { store: evidenceFiles, knownSigner: (s) => keys.has(s) });
}
