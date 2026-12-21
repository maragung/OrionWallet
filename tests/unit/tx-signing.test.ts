/**
 * Golden-vector tests for the signing layer (spec A).
 * All expected values are compiled from real webcli C++ headers at
 * /home/z/my-project/scripts/tx_signing_vectors.txt — port verbatim.
 */
import { describe, it, expect } from 'vitest';
import { keypairFromSeed, sign } from '../../src/crypto/ed25519';
import { base64Encode } from '../../src/crypto/base64';
import { sha256 } from '../../src/crypto/sha256';
import { hexEncode } from '../../src/crypto/hex';
import {
  formatTimestamp,
  decimalText,
  moneyJson,
  signingJson,
  hashJson,
  txHash,
  canonicalJsonForTx,
  type TransactionFields,
} from '../../src/tx/canonical-json';
import {
  txLabel,
  txProfile,
  txSigningDomain,
  validateTxSettings,
  txReportValue,
  txFormat,
  txOperationLabel,
  txSigningBytes,
  signForNetwork,
  signFeeFields,
  checkProgramOffer,
  type TxProfile,
} from '../../src/tx/tx-signing';
import {
  signTransaction,
  verifyTransaction,
  buildTxJson,
  resolveSigningContext,
} from '../../src/tx/builder';

const SEED = new Uint8Array(32);
for (let i = 0; i < 32; i++) SEED[i] = i + 1; // 010203…20
const KP = keypairFromSeed(SEED);
const SK = KP.secretKey;
const PUB_B64 = 'ebVWLo/mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ=';
const ADDR = 'oct7r3ANFFNoFyQJAtiK7JdF65mT62dXLPas7d1CEDmNvEB';
const TO = 'octBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';

const LIMITS = { max_fee: '300000', vm_budget: '500' };

const BASE_TX: TransactionFields = {
  from: ADDR,
  to: TO,
  amount: '1500000',
  nonce: 7,
  ou: '10000',
  timestamp: 1700000000,
  op_type: 'standard',
};

function hexOf(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const DEVNET: TxProfile = txProfile('octra-devnet-9871-cluster', '');

// ─── format_timestamp / decimal_text ────────────────────────────────────────

describe('formatTimestamp / decimalText (golden)', () => {
  it('formats timestamps as canonical floats', () => {
    expect(formatTimestamp(1700000000.0)).toBe('1700000000.0');
    expect(formatTimestamp(1700000123.456)).toBe('1700000123.456');
    expect(formatTimestamp(0.25)).toBe('0.25');
  });

  it('strips leading zeros and throws on non-digits', () => {
    expect(decimalText('00010000')).toBe('10000');
    expect(decimalText('0')).toBe('0');
    expect(decimalText('0012')).toBe('12');
    for (const bad of ['1e6', '', 'abc', '-5', '1.5', null, undefined]) {
      expect(() => decimalText(bad as unknown as string)).toThrow(
        'transaction amount and fee must use decimal whole units',
      );
    }
  });
});

// ─── money / signing / hash JSON goldens ────────────────────────────────────

describe('moneyJson / signingJson / hashJson (golden strings)', () => {
  const encTx: TransactionFields = {
    ...BASE_TX,
    encrypted_data: '{"x":1}',
    message: 'hi',
  };

  it('moneyJson matches golden (no limits)', () => {
    expect(moneyJson(BASE_TX)).toBe(
      '{"from":"' +
        ADDR +
        '","to_":"' +
        TO +
        '","amount":"1500000","nonce":7,' +
        '"ou":"10000","timestamp":1700000000.0',
    );
  });

  it('moneyJson matches golden (limits)', () => {
    expect(moneyJson({ ...BASE_TX, ou: '' }, LIMITS)).toBe(
      '{"from":"' +
        ADDR +
        '","to_":"' +
        TO +
        '","amount":"1500000","nonce":7,' +
        '"max_fee":"300000","vm_budget":"500","timestamp":1700000000.0',
    );
  });

  it('signingJson matches golden (no limits, plain + enc/msg)', () => {
    expect(new TextDecoder().decode(signingJson(BASE_TX))).toBe(
      '{"from":"' +
        ADDR +
        '","to_":"' +
        TO +
        '","amount":"1500000","nonce":7,' +
        '"ou":"10000","timestamp":1700000000.0,"op_type":"standard"}',
    );
    expect(new TextDecoder().decode(signingJson(encTx))).toBe(
      '{"from":"' +
        ADDR +
        '","to_":"' +
        TO +
        '","amount":"1500000","nonce":7,' +
        '"ou":"10000","timestamp":1700000000.0,"op_type":"standard",' +
        '"encrypted_data":"{\\"x\\":1}","message":"hi"}',
    );
  });

  it('signingJson matches golden (limits, op call)', () => {
    expect(
      new TextDecoder().decode(signingJson({ ...BASE_TX, ou: '', op_type: 'call' }, LIMITS)),
    ).toBe(
      '{"from":"' +
        ADDR +
        '","to_":"' +
        TO +
        '","amount":"1500000","nonce":7,' +
        '"max_fee":"300000","vm_budget":"500","timestamp":1700000000.0,"op_type":"call"}',
    );
  });

  it('signingJson without limits is byte-identical to canonicalJsonForTx', async () => {
    const { canonicalJsonForTx } = await import('../../src/tx/canonical-json');
    for (const tx of [BASE_TX, encTx, { ...BASE_TX, op_type: 'call' }]) {
      expect(hexOf(signingJson(tx))).toBe(hexOf(canonicalJsonForTx(tx)));
    }
  });

  it('hashJson matches golden (no limits, line 20)', () => {
    const tx = { ...encTx, signature: 'TESTSIG', public_key: PUB_B64 } as TransactionFields;
    expect(hashJson(tx)).toBe(
      '{"from":"' +
        ADDR +
        '","to_":"' +
        TO +
        '","amount":"1500000","nonce":7,' +
        '"ou":"10000","timestamp":1700000000.0,"signature":"TESTSIG","op_type":"standard",' +
        '"public_key":"' +
        PUB_B64 +
        '","message":"hi","encrypted_data":"{\\"x\\":1}"}',
    );
  });

  it('hashJson matches golden (limits, line 25)', () => {
    const tx = {
      ...BASE_TX,
      ou: '',
      op_type: 'call',
      message: '',
      encrypted_data: '',
      signature: 'TESTSIG',
      public_key: PUB_B64,
    } as TransactionFields;
    expect(hashJson(tx, LIMITS)).toBe(
      '{"from":"' +
        ADDR +
        '","to_":"' +
        TO +
        '","amount":"1500000","nonce":7,' +
        '"max_fee":"300000","vm_budget":"500","timestamp":1700000000.0,' +
        '"signature":"TESTSIG","op_type":"call","public_key":"' +
        PUB_B64 +
        '",' +
        '"message":null,"encrypted_data":null}',
    );
  });

  it('txHash golden hashes (limits: 46835a…, no limits: d301d0…)', () => {
    // The golden hash inputs carry the real public key with an empty
    // signature (the hash exists before the signature does).
    const withLim = txHash(
      { ...BASE_TX, ou: '', op_type: 'call', public_key: PUB_B64 } as TransactionFields,
      LIMITS,
    );
    expect(withLim).toBe('46835a7cd16a75c1cd5436dad5e71e6b2ccf07eed665340a551c49bbcae1b25a');
    const noLim = txHash({ ...BASE_TX, public_key: PUB_B64 } as TransactionFields);
    expect(noLim).toBe('d301d0171fbd02af6b4b3c6860bb1a7d7e76a7f21686f398f32010e8f7bfbfe0');
  });

  it('throws on OU + limits and on over-long fee terms', () => {
    expect(() => moneyJson(BASE_TX, LIMITS)).toThrow('fee order must not contain exact OU');
    expect(() =>
      moneyJson({ ...BASE_TX, ou: '' }, { ...LIMITS, max_fee: '9'.repeat(1025) }),
    ).toThrow('fee order numeric field exceeds network length');
  });
});

// ─── build_tx_json (wire with limits) ───────────────────────────────────────
// The vectors file's build_tx_json section (lines 31-36) is the C++ wallet's
// own JSON dump format (alphabetical, nlohmann std::map). OrionWallet's
// buildTxJson routes through buildNodeWireJson (src/sdk/wire-tx.ts), whose
// key order is the node's Transaction.to_yojson order — existing tests
// (tx-wire-format, sdk-wire-tx) lock that order, and the spec's
// backward-compat rule says those must stay green unmodified. Here we assert
// the limits variants against that node order, with the same VALUES as the
// golden vectors.

describe('buildTxJson with limits (golden values, node wire order)', () => {
  it('limits / no-limits / empty-op variants', () => {
    const signed = (f: TransactionFields): ReturnType<typeof signTransaction> =>
      signTransaction({ secretKey: SK, publicKeyB64: PUB_B64, fields: f });

    const lim = signed({ ...BASE_TX, ou: '', op_type: 'call' });
    lim.signature = '';
    expect(buildTxJson(lim, LIMITS)).toBe(
      '{"from":"' +
        ADDR +
        '","to_":"' +
        TO +
        '","amount":"1500000","nonce":7,' +
        '"max_fee":"300000","vm_budget":"500","timestamp":1700000000,' +
        '"signature":"","op_type":"call","public_key":"' +
        PUB_B64 +
        '"}',
    );

    const noLim = signed(BASE_TX);
    noLim.signature = '';
    expect(buildTxJson(noLim)).toBe(
      '{"from":"' +
        ADDR +
        '","to_":"' +
        TO +
        '","amount":"1500000","nonce":7,' +
        '"ou":"10000","timestamp":1700000000,' +
        '"signature":"","op_type":"standard","public_key":"' +
        PUB_B64 +
        '"}',
    );

    // op_type '' + limits -> 'standard' on the wire (spec section 4).
    const emptyLim = signed({ ...BASE_TX, ou: '', op_type: '' });
    emptyLim.signature = '';
    const emptyWire = JSON.parse(buildTxJson(emptyLim, LIMITS));
    expect(emptyWire.op_type).toBe('standard');
    expect(emptyWire.max_fee).toBe('300000');
    expect(emptyWire.vm_budget).toBe('500');
    expect(emptyWire.ou).toBeUndefined();

    const emptyNoLim = signed({ ...BASE_TX, op_type: '' });
    emptyNoLim.signature = '';
    // Without limits the legacy wire behavior is untouched: '' stays ''
    // (only the limits path normalizes '' -> 'standard', per spec section 4).
    expect(JSON.parse(buildTxJson(emptyNoLim)).op_type).toBe('');

    // OU + limits is a contradiction and must be refused.
    expect(() => buildTxJson(signed(BASE_TX), LIMITS)).toThrow(
      'fee order must not contain exact OU',
    );
  });
});

// ─── tx_operation_label matrix (lines 38-84) ────────────────────────────────

describe('txOperationLabel (full matrix)', () => {
  const fallback = [
    'standard',
    'encrypt',
    'decrypt',
    'key_switch',
    'register_pvac',
    'program_call',
    '',
  ];
  for (const op of fallback) {
    it(`op=${op || '<empty>'} falls back to '' for both modes`, () => {
      expect(txOperationLabel(op, false)).toBe('');
      expect(txOperationLabel(op, true)).toBe('');
    });
  }
  const program = [
    'call',
    'program_deploy',
    'program_exec',
    'multi_exec',
    'upgrade',
    'program_upgrade',
  ];
  for (const op of program) {
    it(`op=${op} -> program labels`, () => {
      expect(txOperationLabel(op, false)).toBe('octra:transaction:program');
      expect(txOperationLabel(op, true)).toBe('octra:fee_order:program');
    });
  }
  const circle = [
    'deploy_circle',
    'circle_deploy',
    'circle_update',
    'circle_call',
    'circle_asset_put',
    'circle_relay',
    'circle_program_update',
  ];
  for (const op of circle) {
    it(`op=${op} -> circle labels`, () => {
      expect(txOperationLabel(op, false)).toBe('octra:transaction:circle');
      expect(txOperationLabel(op, true)).toBe('octra:fee_order:circle');
    });
  }
  it('stealth and claim labels', () => {
    expect(txOperationLabel('stealth', false)).toBe('octra:transaction:stealth');
    expect(txOperationLabel('stealth', true)).toBe('octra:fee_order:stealth');
    expect(txOperationLabel('claim', false)).toBe('octra:transaction:claim');
    expect(txOperationLabel('claim', true)).toBe('octra:fee_order:claim');
  });
  it('deploy throws for both modes', () => {
    expect(() => txOperationLabel('deploy', false)).toThrow('program package required');
    expect(() => txOperationLabel('deploy', true)).toThrow('program package required');
  });
});

// ─── Label length table (spec section 6) ────────────────────────────────────

describe('label length table', () => {
  it('matches the spec table exactly', () => {
    expect('octra:transaction:network'.length).toBe(25);
    expect('octra:transaction:scope'.length).toBe(23);
    expect('octra:transaction:program'.length).toBe(25);
    expect('octra:transaction:circle'.length).toBe(24);
    expect('octra:transaction:stealth'.length).toBe(25);
    expect('octra:transaction:claim'.length).toBe(23);
    expect('octra:transaction:fee_limit'.length).toBe(27);
    expect('octra:fee_order:program'.length).toBe(23);
    expect('octra:fee_order:circle'.length).toBe(22);
    expect('octra:fee_order:stealth'.length).toBe(23);
    expect('octra:fee_order:claim'.length).toBe(21);
  });
});

// ─── tx_signing_bytes framing: golden cases from the vectors file ────────────
// The fixture is generated from /home/z/my-project/scripts/tx_signing_vectors.txt
// (see /home/z/my-project/scripts/gen-framing-cases.ts); every hex is verbatim.

import fixture from './framing-cases.fixture.json';

interface FixtureCase {
  name: string;
  profileChain: string;
  profileDomain: string;
  opType: string;
  ou: string;
  limits: boolean;
  hex: string;
}

const FRAMING_CASES = fixture as FixtureCase[];

describe('txSigningBytes framing (golden cases from vectors file)', () => {
  it('ports every case in the vectors file', () => {
    // The vectors file contains 20 CASE blocks (the spec's count of 19
    // excludes the redundant mainnet-explicit-domain duplicate).
    expect(FRAMING_CASES.length).toBe(20);
  });

  for (const c of FRAMING_CASES) {
    it(`CASE ${c.name}: exact hex + field dissection`, () => {
      const tx: TransactionFields = {
        ...BASE_TX,
        ou: c.limits ? '' : '10000',
        op_type: c.name.startsWith('mainnet/empty-op') ? '' : c.opType,
        encrypted_data: c.name.includes('enc+msg') ? '{"x":1}' : undefined,
        message: c.name.includes('enc+msg') ? 'hi' : undefined,
      };
      const profile = txProfile(c.profileChain, c.profileDomain);
      const bytes = txSigningBytes(profile, tx, c.limits ? LIMITS : null);
      expect(hexOf(bytes)).toBe(c.hex);
      // Field dissection per the vectors file: each put() field round-trips.
      let off = 0;
      const fields: Array<{ len: number; text: string }> = [];
      while (off < bytes.length) {
        const len =
          (bytes[off]! << 24) | (bytes[off + 1]! << 16) | (bytes[off + 2]! << 8) | bytes[off + 3]!;
        off += 4;
        fields.push({ len, text: new TextDecoder().decode(bytes.subarray(off, off + len)) });
        off += len;
      }
      const label = fields[0]!.text;
      // Network case: 3 fields (label, domain, body); others: 4.
      if (label === 'octra:transaction:network') {
        expect(fields.length).toBe(3);
        expect(fields[1]!.text).toBe(profile.chain); // domain === chain here
      } else {
        expect(fields.length).toBe(4);
        expect(fields[1]!.text).toBe(profile.chain);
        expect(fields[2]!.text).toBe(txSigningDomain(profile));
      }
      // Body is always the signingJson output.
      expect(fields[fields.length - 1]!.len).toBe(fields[fields.length - 1]!.text.length);
    });
  }
});

// ─── validate_tx_settings (lines 203-209) ───────────────────────────────────

describe('validateTxSettings / txLabel', () => {
  it('errors', () => {
    expect(() => validateTxSettings(txProfile('', ''))).toThrow(
      'Transaction chain id is not configured in wallet settings',
    );
    expect(() => validateTxSettings(txProfile('bad chain!', ''))).toThrow(
      'Transaction signing settings are invalid',
    );
    expect(() => validateTxSettings(txProfile('a'.repeat(1025), ''))).toThrow(
      'Transaction signing settings are invalid',
    );
    expect(() => validateTxSettings(txProfile('octra-mainnet', 'bad domain!'))).toThrow(
      'Transaction signing settings are invalid',
    );
    expect(() => validateTxSettings(txProfile('octra-mainnet', ''))).not.toThrow();
  });

  it('txLabel boundaries', () => {
    expect(txLabel('a'.repeat(1024))).toBe(true);
    expect(txLabel('a'.repeat(1025))).toBe(false);
    expect(txLabel('')).toBe(false);
  });

  it('txSigningDomain: explicit domain wins, empty falls back to chain', () => {
    expect(txSigningDomain(txProfile('octra-mainnet', ''))).toBe('octra-mainnet');
    expect(txSigningDomain(txProfile('octra-mainnet', 'octra-mainnet-scoped'))).toBe(
      'octra-mainnet-scoped',
    );
  });

  it('txReportValue: missing / empty-string / value forms', () => {
    expect(txReportValue(undefined, 'chain_id')).toBe('<missing>');
    expect(txReportValue({}, 'chain_id')).toBe('<missing>');
    expect(txReportValue({ chain_id: '' }, 'chain_id')).toBe('<historical>');
    expect(txReportValue({ chain_id: 'octra-mainnet' }, 'chain_id')).toBe('octra-mainnet');
    expect(txReportValue({ chain_id: 7 }, 'chain_id')).toBe('7');
  });
});

// ─── tx_format decision table (lines 211-227, 14 rows) ─────────────────────

describe('txFormat decision table', () => {
  const CHAIN = 'octra-devnet-9871-cluster';
  const openingRuntime = (domain: string) => ({
    chain_id: CHAIN,
    tx_signing: { mode: 'opening', domain },
  });

  it('devnet/no tx_signing -> historical', () => {
    expect(txFormat(txProfile(CHAIN, ''), { chain_id: CHAIN }, false)).toBe('historical');
  });
  it('devnet/no tx_signing+fee -> fee-order error', () => {
    expect(() => txFormat(txProfile(CHAIN, ''), { chain_id: CHAIN }, true)).toThrow(
      'Program fee order requires the opening signing profile: wallet chain = ' +
        CHAIN +
        ', rpc signing = historical',
    );
  });
  it('devnet/opening empty dom -> opening', () => {
    expect(txFormat(txProfile(CHAIN, ''), openingRuntime(''), false)).toBe('opening');
  });
  it('devnet/opening explicit dom -> opening', () => {
    expect(
      txFormat(txProfile(CHAIN, 'octra-devnet-9871-cluster'), openingRuntime(CHAIN), false),
    ).toBe('opening');
  });
  it('devnet/mode historical -> mismatch', () => {
    expect(() =>
      txFormat(
        txProfile(CHAIN, ''),
        { chain_id: CHAIN, tx_signing: { mode: 'historical', domain: '' } },
        false,
      ),
    ).toThrow(
      'transaction RPC profile differs: rpc chain = ' +
        CHAIN +
        ', wallet chain = ' +
        CHAIN +
        ', rpc domain = <historical>, wallet domain = , set chain id and signing domain in wallet settings',
    );
  });
  it('devnet/opening alt dom -> mismatch', () => {
    expect(() => txFormat(txProfile(CHAIN, ''), openingRuntime('octra-devnet-alt'), false)).toThrow(
      'transaction RPC profile differs: rpc chain = ' +
        CHAIN +
        ', wallet chain = ' +
        CHAIN +
        ', rpc domain = octra-devnet-alt, wallet domain = , set chain id and signing domain in wallet settings',
    );
  });
  it('devnet/chain mismatch -> mismatch (rpc chain some-other-chain)', () => {
    expect(() => txFormat(txProfile(CHAIN, ''), { chain_id: 'some-other-chain' }, false)).toThrow(
      'transaction RPC profile differs: rpc chain = some-other-chain, wallet chain = ' +
        CHAIN +
        ', rpc domain = <missing>, wallet domain = , set chain id and signing domain in wallet settings',
    );
  });
  it('devnet/no chain_id -> mismatch (rpc chain <missing>)', () => {
    expect(() => txFormat(txProfile(CHAIN, ''), {}, false)).toThrow(
      'transaction RPC profile differs: rpc chain = <missing>, wallet chain = ' +
        CHAIN +
        ', rpc domain = <missing>, wallet domain = , set chain id and signing domain in wallet settings',
    );
  });
  it('devnet/tx_signing string -> unavailable', () => {
    expect(() =>
      txFormat(txProfile(CHAIN, ''), { chain_id: CHAIN, tx_signing: 'oops' }, false),
    ).toThrow(
      'transaction signing profile unavailable: wallet chain = ' + CHAIN + ', wallet domain = ',
    );
  });
  it('devnet/no mode -> mismatch', () => {
    expect(() =>
      txFormat(txProfile(CHAIN, ''), { chain_id: CHAIN, tx_signing: { domain: CHAIN } }, false),
    ).toThrow(
      'transaction RPC profile differs: rpc chain = ' +
        CHAIN +
        ', wallet chain = ' +
        CHAIN +
        ', rpc domain = ' +
        CHAIN +
        ', wallet domain = , set chain id and signing domain in wallet settings',
    );
  });
  it('devnet/domain mismatch (rpc domain octra-mainnet) -> mismatch', () => {
    expect(() =>
      txFormat(
        txProfile(CHAIN, ''),
        { chain_id: CHAIN, tx_signing: { mode: 'opening', domain: 'octra-mainnet' } },
        false,
      ),
    ).toThrow(
      'transaction RPC profile differs: rpc chain = ' +
        CHAIN +
        ', wallet chain = ' +
        CHAIN +
        ', rpc domain = octra-mainnet, wallet domain = , set chain id and signing domain in wallet settings',
    );
  });
  it('mainnet/no tx_signing -> mainnet unavailable error', () => {
    expect(() =>
      txFormat(txProfile('octra-mainnet', ''), { chain_id: 'octra-mainnet' }, false),
    ).toThrow(
      'transaction signing profile unavailable: wallet chain = octra-mainnet, mainnet RPC must report the opening signing profile, update the node or set another RPC',
    );
  });
  it('dev-alt/opening alt dom -> opening', () => {
    expect(
      txFormat(txProfile(CHAIN, 'octra-devnet-alt'), openingRuntime('octra-devnet-alt'), false),
    ).toBe('opening');
  });
  it('dev-alt/opening empty dom -> mismatch (rpc domain <historical>)', () => {
    expect(() =>
      txFormat(
        txProfile(CHAIN, 'octra-devnet-alt'),
        { chain_id: CHAIN, tx_signing: { mode: 'historical', domain: '' } },
        false,
      ),
    ).toThrow(
      'transaction RPC profile differs: rpc chain = ' +
        CHAIN +
        ', wallet chain = ' +
        CHAIN +
        ', rpc domain = <historical>, wallet domain = octra-devnet-alt, set chain id and signing domain in wallet settings',
    );
  });
  it('mainnet/opening and opening+fee -> opening', () => {
    const rt = { chain_id: 'octra-mainnet', tx_signing: { mode: 'opening', domain: '' } };
    expect(txFormat(txProfile('octra-mainnet', ''), rt, false)).toBe('opening');
    expect(txFormat(txProfile('octra-mainnet', ''), rt, true)).toBe('opening');
  });
});

// ─── sign_for_network / sign_fee_fields goldens (seed 010203…20) ───────────

describe('signature goldens (seed 010203…20)', () => {
  it('historical signature (over raw signing_json)', () => {
    const tx: TransactionFields & { signature?: string } = { ...BASE_TX };
    signForNetwork(tx, SK, DEVNET, { chain_id: 'octra-devnet-9871-cluster' });
    expect(tx.signature).toBe(
      'Z4DZBKWRZf0XYHC8sbk4o3wsdgz7+FyMqbJqnLQJZr/wpS46ga1SPntkeX4GjUd+hdflxJGAiqr+QpdH0OLABA==',
    );
    // Historical signs the raw signing JSON.
    const expectedMsg =
      '{"from":"' +
      ADDR +
      '","to_":"' +
      TO +
      '","amount":"1500000","nonce":7,' +
      '"ou":"10000","timestamp":1700000000.0,"op_type":"standard"}';
    expect(new TextDecoder().decode(signingJson(BASE_TX))).toBe(expectedMsg);
  });

  it('opening signature (over tx_signing_bytes)', () => {
    const tx: TransactionFields & { signature?: string } = { ...BASE_TX };
    signForNetwork(tx, SK, DEVNET, {
      chain_id: 'octra-devnet-9871-cluster',
      tx_signing: { mode: 'opening', domain: '' },
    });
    expect(tx.signature).toBe(
      'Rl7JCOKzNZrOOuKFRAiTZ3/oYDp1oPi7Q4DHVZeO20SRg/c6VxnYTY3Gi+vSzSdq/z9vtEDI/IzuZnDjKidXBA==',
    );
    // Opening msg = the same framing as the fixture's devnet/standard case
    // (label 'octra:transaction:network', fields 25/25/202).
    const fixtureCase = FRAMING_CASES.find((c) => c.name === 'devnet/standard')!;
    const bytes = txSigningBytes(DEVNET, BASE_TX);
    expect(hexOf(bytes)).toBe(fixtureCase.hex);
    expect(bytes.length).toBe(4 + 25 + 4 + 25 + 4 + 202);
  });

  it('fee-order signature (mainnet/call+limits framing on devnet)', () => {
    const tx: TransactionFields & { signature?: string; public_key?: string; from: string } = {
      ...BASE_TX,
      ou: '',
      op_type: 'call',
      public_key: PUB_B64,
    };
    signFeeFields(tx, LIMITS, SK, DEVNET);
    expect(tx.signature).toBe(
      'tfl2vZ3RZtoA7A7eN9vA//S1cT9z3KbftO3M6iEXWPFtPSQQ6GRUO1R7o2gCeW9oh282Ose22j48Tl933gpDDQ==',
    );
    // Framing: fee_order:program(23) chain(25) domain(25) body(222).
    const bytes = txSigningBytes(DEVNET, { ...BASE_TX, ou: '', op_type: 'call' }, LIMITS);
    expect(bytes.length).toBe(4 + 23 + 4 + 25 + 4 + 25 + 4 + 222);
  });

  it('signFeeFields rejects a sender that differs from the signing key', () => {
    const tx: TransactionFields & { signature?: string; public_key?: string; from: string } = {
      ...BASE_TX,
      ou: '',
      op_type: 'call',
      public_key: 'otherpubkey',
      from: 'octSomeoneElse',
    };
    expect(() => signFeeFields(tx, LIMITS, SK, DEVNET)).toThrow(
      'fee order sender differs from signing key',
    );
  });
});

// ─── sign_fee_order wire golden (line 245) ──────────────────────────────────

describe('signFeeOrder wire golden', () => {
  it('produces the golden fee-order wire JSON', async () => {
    const { signFeeOrder } = await import('../../src/tx/tx-signing');
    const record = signFeeOrder(
      { ...BASE_TX, ou: '', op_type: 'call', public_key: PUB_B64 },
      LIMITS,
      SK,
      txProfile('octra-devnet-9871-cluster', ''),
    );
    expect(record.signature).toBe(
      'tfl2vZ3RZtoA7A7eN9vA//S1cT9z3KbftO3M6iEXWPFtPSQQ6GRUO1R7o2gCeW9oh282Ose22j48Tl933gpDDQ==',
    );
  });
});

// ─── check_program_offer (lines 248-253) ────────────────────────────────────

describe('checkProgramOffer', () => {
  const goodQuote = () => ({
    operation: 'call',
    fee_format: 'measured_program',
    vm_budget: '500',
    parent_epoch: 3,
    parent_root: 'a'.repeat(64),
    operation_floor_raw: '100',
    unit_price_raw: '2',
    reservation_raw: '1000', // max(100, 2*500)=1000
  });

  it('accepts a good quote', () => {
    expect(() => checkProgramOffer(goodQuote(), 'call', LIMITS)).not.toThrow();
  });
  it('good quote but wrong op -> differs', () => {
    expect(() => checkProgramOffer(goodQuote(), 'upgrade', LIMITS)).toThrow(
      'Program quote differs from the requested terms',
    );
  });
  it('err reservation -> reservation differs', () => {
    const q = { ...goodQuote(), reservation_raw: '999' };
    expect(() => checkProgramOffer(q, 'call', LIMITS)).toThrow(
      'Program reservation differs from its price and budget',
    );
  });
  it('err root -> no valid parent root', () => {
    const q = { ...goodQuote(), parent_root: 'ZZZ' };
    expect(() => checkProgramOffer(q, 'call', LIMITS)).toThrow(
      'Program price has no valid parent root',
    );
  });
  it('err vm -> differs from requested terms', () => {
    const q = { ...goodQuote(), vm_budget: '501' };
    expect(() => checkProgramOffer(q, 'call', LIMITS)).toThrow(
      'Program quote differs from the requested terms',
    );
  });
  it('err cap (reservation > max_fee) -> exceeds approved fee', () => {
    // reservation must still equal max(floor, unit*vm_budget) to reach the cap
    // check: floor=400000 > max_fee=300000, unit=1 -> expected=400000.
    const q = {
      ...goodQuote(),
      operation_floor_raw: '400000',
      unit_price_raw: '1',
      reservation_raw: '400000',
    };
    expect(() => checkProgramOffer(q, 'call', LIMITS)).toThrow(
      'Program reservation exceeds the approved fee',
    );
  });
});

// ─── Backward compat + round-trips ──────────────────────────────────────────

describe('signTransaction backward compatibility', () => {
  it('without options is byte-identical to the legacy path', () => {
    const legacy = signTransaction({ secretKey: SK, publicKeyB64: PUB_B64, fields: BASE_TX });
    const canon = canonicalJsonForTx(BASE_TX);
    expect(legacy.signature).toBe(base64Encode(sign(canon, SK)));
    expect(legacy.hash).toBe(hexEncode(sha256(canon)));
  });

  it('verifyTransaction round-trips both formats', () => {
    const hist = signTransaction({ secretKey: SK, publicKeyB64: PUB_B64, fields: BASE_TX });
    expect(verifyTransaction(hist)).toBe(true);

    const openingRuntime = {
      chain_id: 'octra-devnet-9871-cluster',
      tx_signing: { mode: 'opening', domain: '' },
    };
    const open = signTransaction(
      { secretKey: SK, publicKeyB64: PUB_B64, fields: BASE_TX },
      { profile: DEVNET, runtime: openingRuntime },
    );
    expect(verifyTransaction(open, { profile: DEVNET, runtime: openingRuntime })).toBe(true);
    // Cross-format: opening signature does NOT verify as historical.
    expect(verifyTransaction(open)).toBe(false);
  });

  it('resolveSigningContext throws on RPC failure', async () => {
    const rpc = {
      getRuntimeVersion: async () => ({ ok: false, status: 500 }),
    };
    await expect(
      resolveSigningContext({ chainId: 'octra-mainnet', signingDomain: '' }, rpc),
    ).rejects.toThrow('cannot verify transaction RPC network');
  });

  it('resolveSigningContext returns profile+runtime+format', async () => {
    const runtime = {
      chain_id: 'octra-devnet-9871-cluster',
      tx_signing: { mode: 'opening', domain: '' },
    };
    const rpc = { getRuntimeVersion: async () => ({ ok: true, status: 200, result: runtime }) };
    const ctx = await resolveSigningContext(
      { chainId: 'octra-devnet-9871-cluster', signingDomain: '' },
      rpc,
    );
    expect(ctx.format).toBe('opening');
    expect(ctx.profile.chain).toBe('octra-devnet-9871-cluster');
  });
});
