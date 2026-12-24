import type { paths as ProposedPaths } from './proposed'
import type { paths as RealPaths } from './schema'

type HttpMethod = 'get' | 'put' | 'post' | 'delete' | 'options' | 'head' | 'patch' | 'trace'

/** The methods a path item defines; openapi-typescript writes the others as `method?: never`. */
type DefinedMethods<Item> = {
  [M in HttpMethod & keyof Item]-?: [Exclude<Item[M], undefined>] extends [never] ? never : M
}[HttpMethod & keyof Item]

type MergeItem<Real, Proposed> = Omit<Real, DefinedMethods<Proposed>> & Pick<Proposed, DefinedMethods<Proposed>>

/**
 * vendor-api's real routes (`schema.d.ts`, from `services/vendor-api/openapi.json`) with the ones it
 * still has to build (`proposed.d.ts`, from `openapi/proposed.yaml`). A method in the proposal
 * replaces the same method of the same path; the path's other methods stay real.
 */
type ProposedKeys = string extends keyof ProposedPaths ? never : keyof ProposedPaths // an empty proposal is `Record<string, never>`: no keys, not every key

export type VendorApiPaths = {
  [P in keyof RealPaths | ProposedKeys]: P extends ProposedKeys
    ? P extends keyof RealPaths
      ? MergeItem<RealPaths[P], ProposedPaths[P & keyof ProposedPaths]>
      : ProposedPaths[P & keyof ProposedPaths]
    : P extends keyof RealPaths
      ? RealPaths[P]
      : never
}

/** Every route the admin may call: vendor-api's, under `/v1/admin`. */
export type ApiPaths = VendorApiPaths
