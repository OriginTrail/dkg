import { Interface } from 'ethers';
import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { DeployFunction } from 'hardhat-deploy/types';

import { requireStateResetsBeforeHub } from '../../utils/conviction-service-deploy';
import { deployerMayCallHub } from '../../utils/hub-owner';

/** One forwarded call, decoded against its target's ABI when that is available. */
function describeCall(
  hre: HardhatRuntimeEnvironment,
  contractName: string,
  data: string,
): string {
  try {
    const parsed = new Interface(hre.helpers.getAbi(contractName)).parseTransaction({ data });
    if (parsed) {
      return `${contractName}.${parsed.name}(${parsed.args.map((a) => String(a)).join(', ')})`;
    }
  } catch {
    // Fall through to the raw calldata.
  }
  return `${contractName} <- ${data}`;
}

/**
 * The Hub transaction's target, value and calldata, and what it does, decoded,
 * in the order the Hub applies it.
 */
function printDecodedHubTransaction(hre: HardhatRuntimeEnvironment, hubAddress: string, data: string) {
  const { newContracts, newAssetStorageContracts, contractsForReinitialization, setParametersEncodedData } =
    hre.helpers;
  const names = new Map<string, string>();
  for (const [name, c] of Object.entries(hre.helpers.contractDeployments.contracts)) {
    names.set(c.evmAddress.toLowerCase(), name);
  }
  const nameOf = (address: unknown) => names.get(String(address).toLowerCase()) ?? 'unknown';

  console.log(`[Hub]   to:    ${hubAddress}`);
  console.log('[Hub]   value: 0');
  console.log(`[Hub]   data:  ${data}`);
  console.log('[Hub] Decoded, in the order the Hub applies it:');
  console.log('[Hub]   1. register in the contract set (Hub.setContractAddress semantics):');
  for (const c of newContracts) console.log(`[Hub]        ${c.name} -> ${c.addr}`);
  if (newContracts.length === 0) console.log('[Hub]        none');
  console.log('[Hub]   2. register as asset storages:');
  for (const c of newAssetStorageContracts) console.log(`[Hub]        ${c.name} -> ${c.addr}`);
  if (newAssetStorageContracts.length === 0) console.log('[Hub]        none');
  console.log('[Hub]   3. call initialize(), in this order:');
  contractsForReinitialization.forEach((a, i) =>
    console.log(`[Hub]        ${String(i + 1).padStart(2)}. ${String(a)} (${nameOf(a)})`),
  );
  if (contractsForReinitialization.length === 0) console.log('[Hub]        none');
  console.log('[Hub]   4. forward, through Hub.forwardCall:');
  for (const f of setParametersEncodedData) {
    for (const d of f.encodedData) console.log(`[Hub]        ${describeCall(hre, String(f.contractName), String(d))}`);
  }
  if (setParametersEncodedData.length === 0) console.log('[Hub]        none');
}

/** The transaction as JSON, to send by hand, and why it goes before any further run. */
function printTransactionToSend(hubAddress: string, data: string) {
  console.log(`[Hub] Hub owner transaction (JSON): ${JSON.stringify({ to: hubAddress, value: '0', data })}`);
  console.log(
    '[Hub] Send it before any further deploy run on this network: the deployments file now records these ' +
      'contracts as deployed, so a later run would neither deploy nor register them, and the transaction it ' +
      'prints would revert.',
  );
}

/**
 * Print the Hub transaction for the Hub owner to send, decoded, as 057 prints
 * its own go-live step when the deployer is not the Hub owner.
 */
function printHubOwnerTransaction(
  hre: HardhatRuntimeEnvironment,
  hubAddress: string,
  data: string,
  hubOwner: string,
  deployer: string,
) {
  console.log(
    `[Hub] The deployer ${deployer} is neither the Hub owner ${hubOwner} nor an owner it reports, so it ` +
      'cannot call Hub.setAndReinitializeContracts. The contracts above are deployed, and recorded in the ' +
      'deployments file, but they are not registered, initialized or parameterized until the Hub owner ' +
      'sends this transaction:',
  );
  printDecodedHubTransaction(hre, hubAddress, data);
  printTransactionToSend(hubAddress, data);
}

/** The part of a sent transaction (ethers' ContractTransactionResponse) the send path reads. */
interface SentHubTransaction {
  hash: string;
  wait(): Promise<{ blockNumber: number; status: number | null; gasUsed: bigint } | null>;
}

/**
 * Send the Hub transaction from a deployer that may call the Hub. Before it
 * goes, print it, decoded, as the other path does; once it is mined, its hash
 * and block. If it is not sent, or does not complete, print it to send by
 * hand, so the run can be finished, and rethrow.
 */
async function sendHubTransaction(
  hre: HardhatRuntimeEnvironment,
  send: () => Promise<SentHubTransaction>,
  hubAddress: string,
  data: string,
  hubOwner: string,
  deployer: string,
) {
  console.log(
    `[Hub] The deployer ${deployer} may call Hub.setAndReinitializeContracts: it is the Hub owner ${hubOwner}, ` +
      'or an owner it reports. This run sends this transaction itself, now:',
  );
  printDecodedHubTransaction(hre, hubAddress, data);
  let hash: string | undefined;
  try {
    const tx = await send();
    hash = tx.hash;
    console.log(`[Hub] Sent: ${tx.hash}. Waiting for it to be mined.`);
    const receipt = await tx.wait();
    console.log(
      `[Hub] Mined: ${tx.hash} in block ${receipt?.blockNumber}, status ${receipt?.status}, gas used ${receipt?.gasUsed}.`,
    );
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.log(
      hash === undefined
        ? `[Hub] The Hub transaction was not sent: ${reason}`
        : `[Hub] The Hub transaction ${hash} did not complete: ${reason}. Look it up first: if it was mined ` +
            'with status 1, this run is complete and nothing below is to be sent.',
    );
    console.log(
      '[Hub] The contracts above are deployed, and recorded in the deployments file, but they are not ' +
        'registered, initialized or parameterized until this transaction is sent, by the deployer again or ' +
        'by the Hub owner:',
    );
    printTransactionToSend(hubAddress, data);
    throw err;
  }
}

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const {
    newContracts,
    newAssetStorageContracts,
    contractsForReinitialization,
    setParametersEncodedData,
    newHashFunctions,
    newScoreFunctions,
  } = hre.helpers;

  const noChangesWereMade = [
    newContracts,
    newAssetStorageContracts,
    setParametersEncodedData,
    newHashFunctions,
    newScoreFunctions,
  ].every((arr) => arr.length === 0);

  console.log(`New or redeployed contracts: ${JSON.stringify(newContracts)}`);
  console.log(
    `New or redeployed Asset Storage contracts: ${JSON.stringify(newAssetStorageContracts)}`,
  );
  console.log(
    `New or redeployed hash functions set in the proxy: ${JSON.stringify(newHashFunctions)}`,
  );
  console.log(
    `New or redeployed score functions set in the proxy: ${JSON.stringify(newScoreFunctions)}`,
  );
  console.log(
    `Initialized contracts: ${JSON.stringify(contractsForReinitialization)}`,
  );
  console.log(
    `Encoded data for parameters settings: ${JSON.stringify(setParametersEncodedData)}`,
  );

  if (
    !noChangesWereMade &&
    !['development'].includes(hre.network.config.environment)
  ) {
    const hubAddress =
      hre.helpers.contractDeployments.contracts['Hub'].evmAddress;

    console.log(`Hub: ${hubAddress}`);

    const Hub = await hre.ethers.getContractAt('Hub', hubAddress);

    // The new store has no prior state. The first registration must switch
    // the facade and refresh KAL's cached facade address in this same batch.
    if (newContracts.some((entry) => entry.name === 'ContextGraphPublisherStorage')) {
      if (await Hub['isContract(string)']('ContextGraphPublisherStorage')) {
        throw new Error('OT-RFC-76: publisher storage is already registered. Refusing to replace it.');
      }
      const facade = newContracts.find((entry) => entry.name === 'ContextGraphs')?.addr;
      const kal = newContracts.find((entry) => entry.name === 'KnowledgeAssetsLifecycle')?.addr
        ?? await Hub.getContractAddress('KnowledgeAssetsLifecycle');
      const initialized = new Set(contractsForReinitialization.map((addr) => String(addr).toLowerCase()));
      if (!facade || !initialized.has(String(facade).toLowerCase()) || !initialized.has(String(kal).toLowerCase())) {
        throw new Error('OT-RFC-76: the Hub switch must register ContextGraphs and initialize both it and KnowledgeAssetsLifecycle.');
      }
    }

    // Right before the transaction is printed or sent: a marketplace storage the Hub names that it would register a
    // new one in place of is started over only where that is allowed, behind the write barrier of a
    // ServiceSpendingStorage, which step 000 checked first. A refusal prints and sends nothing.
    await requireStateResetsBeforeHub(hre);

    // Send the Hub transaction only when the deployer may, printing it first.
    // Otherwise (a deployer that is neither the Hub owner nor an owner of a
    // multisig that owns the Hub) print it, decoded, for the Hub owner to send,
    // and leave the contracts unregistered.
    const { deployer } = await hre.getNamedAccounts();
    const hubOwner: string = await Hub.owner();
    const data = Hub.interface.encodeFunctionData('setAndReinitializeContracts', [
      newContracts,
      newAssetStorageContracts,
      contractsForReinitialization,
      setParametersEncodedData,
    ]);
    if (!(await deployerMayCallHub(hre, hubOwner, deployer))) {
      printHubOwnerTransaction(hre, hubAddress, data, hubOwner, deployer);
      return;
    }

    await sendHubTransaction(
      hre,
      () =>
        Hub.setAndReinitializeContracts(
          newContracts,
          newAssetStorageContracts,
          contractsForReinitialization,
          setParametersEncodedData,
        ),
      hubAddress,
      data,
      hubOwner,
      deployer,
    );
  }
};

export default func;
func.runAtTheEnd = true;
