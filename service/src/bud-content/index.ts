import { getBlobStore } from "../blob/index.js";
import { DatabaseBudContentPointer } from "./pointer.js";
import { BudRepository } from "./repository.js";

export * from "./repository.js";
export * from "./attribution.js";
export { DatabaseBudContentPointer } from "./pointer.js";

let shared: BudRepository | null = null;

/** The service's Bud content repository, on the configured blob store. */
export function getBudRepository(): BudRepository {
  shared ??= new BudRepository(getBlobStore(), new DatabaseBudContentPointer());
  return shared;
}
