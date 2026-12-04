export type VerifiableDiscovery = {verifiedBySources: boolean} | {verified: boolean};

export interface DiscoveryResultGroups<T extends VerifiableDiscovery> {
  verified: T[];
  discoveryLeads: T[];
}

export function partitionDiscoveryResults<T extends VerifiableDiscovery>(
  results: readonly T[],
): DiscoveryResultGroups<T> {
  const verified: T[] = [];
  const discoveryLeads: T[] = [];

  for (const result of results) {
    const isVerified = 'verifiedBySources' in result ? result.verifiedBySources : result.verified;
    (isVerified ? verified : discoveryLeads).push(result);
  }

  return {verified, discoveryLeads};
}
