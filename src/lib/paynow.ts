// Builds an EMVCo-compliant PayNow QR payload (Singapore).
// Format reverse-engineered from the public EMVCo "Merchant Presented QR" spec,
// which PayNow is built on. No official PayNow/MAS library exists for this.

const tlv = (id: string, value: string): string => {
  if (value.length > 99) {
    throw new Error(`PayNow QR field ${id} value too long (${value.length} chars)`);
  }
  return `${id}${value.length.toString().padStart(2, '0')}${value}`;
};

// CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF) - the checksum required by the EMVCo spec.
const crc16ccitt = (input: string): string => {
  let crc = 0xffff;
  for (let i = 0; i < input.length; i++) {
    crc ^= input.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
};

// Accepts "91234567", "+6591234567", "6591234567", with spaces/dashes - normalizes to +65XXXXXXXX.
export const normalizeSgMobile = (raw: string): string | null => {
  const digits = raw.replace(/[^\d]/g, '');
  let local = digits;
  if (local.startsWith('65') && local.length === 10) {
    local = local.slice(2);
  }
  if (local.length !== 8 || !/^[89]/.test(local)) {
    return null;
  }
  return `+65${local}`;
};

export const isValidSgMobile = (raw: string): boolean => normalizeSgMobile(raw) !== null;

interface PayNowQrInput {
  mobile: string; // already normalized, e.g. "+6591234567"
  amount: number;
  recipientName: string;
  reference?: string;
}

export const buildPayNowPayload = ({ mobile, amount, recipientName, reference }: PayNowQrInput): string => {
  const merchantAccountInfo =
    tlv('00', 'SG.PAYNOW') +
    tlv('01', '0') + // proxy type: 0 = mobile number
    tlv('02', mobile) +
    tlv('03', '0'); // amount is fixed, not editable by payer

  const additionalData = reference ? tlv('62', tlv('01', reference.slice(0, 25))) : '';

  const payload =
    tlv('00', '01') + // payload format indicator
    tlv('01', '12') + // point of initiation: dynamic (one-time, has a fixed amount)
    tlv('26', merchantAccountInfo) +
    tlv('52', '0000') + // merchant category code (unused for P2P)
    tlv('53', '702') + // currency: SGD
    tlv('54', amount.toFixed(2)) +
    tlv('58', 'SG') +
    tlv('59', (recipientName || 'NA').slice(0, 25)) +
    tlv('60', 'Singapore') +
    additionalData;

  const withCrcTag = `${payload}6304`;
  return `${withCrcTag}${crc16ccitt(withCrcTag)}`;
};
