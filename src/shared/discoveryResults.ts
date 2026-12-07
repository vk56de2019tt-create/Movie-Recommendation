import type {VerificationStatus} from './types';

export type VerifiableDiscovery = {verifiedBySources: boolean} | {verified: boolean};

export interface DiscoveryResultGroups<T extends VerifiableDiscovery> {
  verified: T[];
  discoveryLeads: T[];
}

export interface VerificationDimensionResult {
  catalogVerified: boolean;
  constraintsVerified: boolean | null;
  verificationStatus: VerificationStatus;
  unverifiedConstraints: string[];
  verifiedBySources: boolean;
}

export function computeVerificationFields(
  catalogVerified: boolean,
  unverifiedConstraints: string[],
  hasConstraintViolation = false,
): VerificationDimensionResult {
  const constraintsVerified: boolean | null = hasConstraintViolation
    ? false
    : unverifiedConstraints.length === 0
      ? true
      : null;

  let verificationStatus: VerificationStatus;
  if (catalogVerified && constraintsVerified === true) {
    verificationStatus = 'fully_verified';
  } else if (catalogVerified) {
    verificationStatus = 'catalog_verified_partial_constraints';
  } else if (constraintsVerified === true) {
    verificationStatus = 'constraints_verified_discovery_lead';
  } else {
    verificationStatus = 'discovery_lead';
  }

  return {
    catalogVerified,
    constraintsVerified,
    verificationStatus,
    unverifiedConstraints: [...unverifiedConstraints],
    // Strict backward-compatible summary boolean: both catalog identity AND explicit constraints verified.
    verifiedBySources: catalogVerified && constraintsVerified === true,
  };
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
