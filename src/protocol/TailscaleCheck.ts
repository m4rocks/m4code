// The protocol types: edited by hand, shared by the host and the client.

/**
 * Tailscale connectivity and HTTPS Serve status on this host.
 */
export type TailscaleCheck = { installed: boolean, connected: boolean, dnsName: string | null, ipv4: string | null, httpsUrl: string | null, httpsError: string | null, };
