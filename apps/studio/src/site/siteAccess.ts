import { openSiteArchive } from "../../../../packages/masterplan/src/siteArchive.ts";
import { SiteStore } from "../../../../packages/masterplan/src/siteStore.ts";
import { loadSite, readSiteCreation, readSiteHead, saveSite, SiteOperation, SitePublicationUnconfirmed } from "../projectStore/sites.ts";
import { webProjectSource } from "../projectStore/streams.ts";
import { branchSite } from "./exchange.ts";
import { flatSite, type SiteTarget } from "./session.ts";

export { siteDisplayName } from "../projectStore/sites.ts";

export function createNamedSite(name: string, id?: string) {
  return SiteStore.create(flatSite(id), {}, [], { name });
}

async function importSite(file: File, operation: SiteOperation) {
  const store = await openSiteArchive(webProjectSource(file, operation.signal), operation.signal);
  return await readSiteHead(store.frame.plan.id, operation) ? branchSite(store) : store;
}

/** Prepare and publish a target without changing the current selection. */
export async function prepareSiteTarget(target: SiteTarget, operation = new SiteOperation()): Promise<SiteStore> {
  operation.check();
  if (target.kind === "open") return loadSite(target.id, operation);
  const creation = target.kind === "new" ? target.creation : undefined;
  const store = target.kind === "new" ? await createNamedSite(target.name, creation?.id)
    : target.kind === "import" ? await importSite(target.file, operation) : target.store;
  try {
    await saveSite(store, null, [], operation, creation);
  } catch (error) {
    if (creation) {
      const head = await readSiteCreation(creation.id, creation.proof, operation)
        .catch(cause => { throw new SitePublicationUnconfirmed(cause); });
      if (head) return loadSite(creation.id, operation);
    }
    throw error;
  }
  return store;
}
