// Catalog of supported machine/controller models.
//
// Picking a model in the UI fills in the vend parameters, so installers aren't
// typing pulse timings from memory. Everything here is derived from
// manufacturer documentation - see the `notes` on each entry.
//
// IMPORTANT: `coinValueCents` is a DEFAULT, not a fact about the model. It must
// match the "Value of Coin 1" actually programmed into that specific machine's
// setup menu. If they disagree we under- or over-pulse. Verify on site.
// Prices are site decisions and are set per pocket, not per model.
import { LaundryControlType, PocketType, PricingMode } from './types';

export interface ModelPocketSpec {
  pocketType: PocketType;
  label: string;
  defaultPriceCents: number;
  pricingMode: PricingMode;
  /** Accumulator mode only (machine-enforced ceiling). */
  maxMinutes?: number;
  expectedCycleMinutes: number;
  runningWattsThreshold: number;
}

export interface MachineModelSpec {
  id: string;
  brand: string;
  model: string;
  description: string;
  controlType: LaundryControlType;
  /** Control code embedded in the model number: PD/PR/PN. */
  controlCode?: string;
  coinValueCents: number;
  pulseLengthMs: number;
  pulseIntervalMs: number;
  maxPulsesPerVend: number;
  pockets: ModelPocketSpec[];
  vendSupported: boolean;
  notes: string[];
}

// Maytag/Whirlpool control codes, per service manual W11262425 model-number
// designations: PD = "Processor Coin drop", PR = "Processor Reader",
// PN = "Processor Non-coin".
//
// Pulse timings: Card Concepts (FasCard) Maytag single-vend configuration -
// standard pulse harness 32ms/250ms, MLV+ digital harness 24ms/150ms.
const MAYTAG_PULSE_DEFAULTS = {
  coinValueCents: 25,
  pulseLengthMs: 32,
  pulseIntervalMs: 250,
  maxPulsesPerVend: 40,
};

const washerPocket = (priceCents: number): ModelPocketSpec => ({
  pocketType: PocketType.WASHER,
  label: 'Washer',
  defaultPriceCents: priceCents,
  pricingMode: PricingMode.FIXED_VEND,
  expectedCycleMinutes: 35,
  runningWattsThreshold: 50,
});

const dryerPocket = (priceCents: number, accumulator: boolean): ModelPocketSpec => ({
  pocketType: PocketType.DRYER,
  label: 'Dryer',
  defaultPriceCents: priceCents,
  pricingMode: accumulator ? PricingMode.ACCUMULATOR : PricingMode.FIXED_VEND,
  // MLE22/MLG22 dryer caps accumulated time at 75 minutes.
  maxMinutes: accumulator ? 75 : undefined,
  expectedCycleMinutes: 45,
  runningWattsThreshold: 50,
});

export const MACHINE_MODELS: MachineModelSpec[] = [
  {
    id: 'maytag-mle22pd',
    brand: 'Maytag',
    model: 'MLE22PDAYW',
    description: 'Commercial stack washer / electric dryer, 27", coin drop ready',
    controlType: LaundryControlType.PD_COIN_PULSE,
    controlCode: 'PD',
    ...MAYTAG_PULSE_DEFAULTS,
    pockets: [washerPocket(250), dryerPocket(175, true)],
    vendSupported: true,
    notes: [
      'Control code PD = "Processor Coin drop" (service manual W11262425).',
      'Gen1 debit pulses represent the equivalent of one coin (Coin 1) per the MLE22 installation manual - this is the manufacturer-sanctioned way to vend it.',
      'Washer and dryer SHARE ONE COIN INPUT. A pulse vend cannot choose which drum runs; the user selects at the machine. Revenue is attributed to whichever pocket actually starts.',
      'Confirm "Value of Coin 1" and enable "Clear Escrow" in the machine setup menu before going live.',
    ],
  },
  {
    id: 'maytag-mlg22pd',
    brand: 'Maytag',
    model: 'MLG22PDAWW',
    description: 'Commercial stack washer / gas dryer, 27", coin drop ready',
    controlType: LaundryControlType.PD_COIN_PULSE,
    controlCode: 'PD',
    ...MAYTAG_PULSE_DEFAULTS,
    pockets: [washerPocket(250), dryerPocket(175, true)],
    vendSupported: true,
    notes: [
      'Gas sibling of the MLE22PD; identical control and vend interface.',
      'Washer and dryer share one coin input - see the MLE22PD notes.',
    ],
  },
  {
    id: 'maytag-mle22pr',
    brand: 'Maytag',
    model: 'MLE22PRAYW',
    description: 'Commercial stack washer / electric dryer, card reader ready & non-vend',
    controlType: LaundryControlType.PR_SERIAL_DEBIT,
    controlCode: 'PR',
    ...MAYTAG_PULSE_DEFAULTS,
    pockets: [washerPocket(250), dryerPocket(175, true)],
    vendSupported: false,
    notes: [
      'Control code PR = "Processor Reader" - built for a Gen2 serial debit card reader.',
      'NOT VENDABLE BY THIS SYSTEM: Whirlpool does not publish the serial debit protocol. You need a licensed reader module.',
      'Do not attach an experimental Gen2 device: the machine latches into Serial mode on detection and cannot be reverted to Pulse mode.',
      'If the coin drop is still fitted, you can wire the coin input and register it as a PD/pulse machine instead.',
    ],
  },
  {
    id: 'maytag-mhn33pd',
    brand: 'Maytag',
    model: 'MHN33PD',
    description: 'Commercial front-load washer, single pocket, coin drop',
    controlType: LaundryControlType.PD_COIN_PULSE,
    controlCode: 'PD',
    ...MAYTAG_PULSE_DEFAULTS,
    pockets: [washerPocket(250)],
    vendSupported: true,
    notes: [
      'Single-pocket cabinet, so a vend unambiguously targets this washer.',
      'Confirm "Value of Coin 1" in the machine setup menu.',
    ],
  },
  {
    id: 'maytag-mde22pd',
    brand: 'Maytag',
    model: 'MDE22PD',
    description: 'Commercial electric dryer, single pocket, coin drop',
    controlType: LaundryControlType.PD_COIN_PULSE,
    controlCode: 'PD',
    ...MAYTAG_PULSE_DEFAULTS,
    pockets: [dryerPocket(175, true)],
    vendSupported: true,
    notes: [
      'Single-pocket cabinet, so a vend unambiguously targets this dryer.',
      'Accumulator pricing: pulses buy run time up to the machine ceiling.',
    ],
  },
  {
    id: 'generic-coin-pulse-stack',
    brand: 'Generic',
    model: 'Coin-pulse stack (custom)',
    description: 'Any stacked washer/dryer with a dry-contact coin input',
    controlType: LaundryControlType.PD_COIN_PULSE,
    ...MAYTAG_PULSE_DEFAULTS,
    pockets: [washerPocket(250), dryerPocket(175, false)],
    vendSupported: true,
    notes: [
      'Use when the exact model is not in the catalog. Verify coin value and pulse timings against the machine and payment-system documentation.',
    ],
  },
  {
    id: 'generic-coin-pulse-single',
    brand: 'Generic',
    model: 'Coin-pulse single (custom)',
    description: 'Any single washer or dryer with a dry-contact coin input',
    controlType: LaundryControlType.PD_COIN_PULSE,
    ...MAYTAG_PULSE_DEFAULTS,
    pockets: [washerPocket(250)],
    vendSupported: true,
    notes: ['Pocket type is chosen when registering the machine.'],
  },
  {
    id: 'monitor-only',
    brand: 'Generic',
    model: 'Monitor only (no vend)',
    description: 'Cycle and energy monitoring with no vend interface wired',
    controlType: LaundryControlType.MANUAL,
    coinValueCents: 25,
    pulseLengthMs: 32,
    pulseIntervalMs: 250,
    maxPulsesPerVend: 0,
    pockets: [washerPocket(0)],
    vendSupported: false,
    notes: [
      'Tracks cycles and energy from power monitoring only. Credits cannot start these machines.',
      'Use for machines owned by a laundry route operator where you are not permitted to touch the control board.',
    ],
  },
];

export function getModel(id: string): MachineModelSpec | undefined {
  return MACHINE_MODELS.find((m) => m.id === id);
}
