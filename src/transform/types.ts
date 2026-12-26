type Nullable<T> = T | null | undefined;

type TemperatureReading = Nullable<{ Celsius?: Nullable<number>; Fahrenheit?: Nullable<number> }>;

export interface TivePayload {
  DeviceId: string;
  DeviceName: string;
  EntryTimeEpoch: number;
  AccountId?: number;
  ShipmentId?: Nullable<string>;
  Shipment?: Nullable<{ Id?: Nullable<string> }>;
  Temperature?: TemperatureReading;
  ProbeTemperature?: TemperatureReading;
  Humidity?: Nullable<{ Percentage?: Nullable<number> }>;
  Light?: Nullable<{ Lux?: Nullable<number> }>;
  Accelerometer?: Nullable<{ G?: Nullable<number>; X?: Nullable<number>; Y?: Nullable<number>; Z?: Nullable<number> }>;
  Battery?: Nullable<{ Percentage?: Nullable<number> }>;
  Cellular?: Nullable<{ Dbm?: Nullable<number> }>;
  Location: {
    Latitude: number;
    Longitude: number;
    FormattedAddress?: Nullable<string>;
    LocationMethod?: unknown;
    Accuracy?: Nullable<{ Meters?: Nullable<number>; Kilometers?: Nullable<number>; Miles?: Nullable<number> }>;
    WifiAccessPointUsedCount?: Nullable<number>;
  };
}

interface PaxafeBase {
  device_id: string;
  device_imei: string;
  timestamp: number;
  provider: 'Tive';
  type: 'Active';
}

export interface PaxafeSensor extends PaxafeBase {
  temperature: number | null;
  humidity: number | null;
  light_level: number | null;
  accelerometer: {
    x: number | null;
    y: number | null;
    z: number | null;
    magnitude: number | null;
  } | null;
  tilt: null;
  box_open: null;
}

export type LocationSource = 'GPS' | 'WiFi' | 'Cellular';

export type AccuracyCategory = 'High' | 'Medium' | 'Low';

export interface PaxafeAddress {
  street: string | null;
  locality: string | null;
  state: string | null;
  country: string | null;
  postal_code: string | null;
  full_address: string;
}

export interface PaxafeLocation extends PaxafeBase {
  latitude: number;
  longitude: number;
  altitude: null;
  location_accuracy: number | null;
  location_accuracy_category: AccuracyCategory | null;
  location_source: LocationSource | null;
  address: PaxafeAddress | null;
  battery_level: number | null;
  cellular_dbm: number | null;
  cellular_network_type: null;
  cellular_operator: null;
  wifi_access_points: number | null;
}

export type QualityFlag =
  | 'temperature_sentinel'
  | 'temperature_from_fahrenheit'
  | 'probe_temperature_sentinel'
  | 'probe_temperature_from_fahrenheit';

/** What the reading keeps beyond the two PAXAFE documents. */
export interface ReadingMetadata {
  probe_temperature: number | null;
  account_id: number | null;
  shipment_id: string | null;
  quality_flags: QualityFlag[];
}
