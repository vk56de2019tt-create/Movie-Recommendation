export interface DiscoveryResultGroups<T extends {verifiedBySources: boolean}> {
  verified: T[];
  discoveryLeads: T[];
}

export function partitionDiscoveryResults<T extends {verifiedBySources: boolean}>(
  results: readonly T[],
): DiscoveryResultGroups<T> {
  const verified: T[] = [];
  const discoveryLeads: T[] = [];

  for (const result of results) {
    (result.verifiedBySources ? verified : discoveryLeads).push(result);
  }

  return {verified, discoveryLeads};
}
