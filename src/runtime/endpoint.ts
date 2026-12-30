/** Decouples HTTP endpoint lookup (`upload.ts`) from the full RPC facade (`api.ts`) to avoid a runtime cycle. */

export type EndpointResolver = (hostId?: string | null) => { url: string; token: string | null } | null;

let resolver: EndpointResolver = () => null;

export function registerEndpointResolver(next: EndpointResolver): void {
  resolver = next;
}

export function resolveConnectionEndpoint(hostId?: string | null): { url: string; token: string | null } | null {
  return resolver(hostId);
}
