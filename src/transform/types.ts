type Nullable<T> = T | null | undefined;

export interface TivePayload {
  DeviceId: string;
  DeviceName: string;
  EntryTimeEpoch: number;
  Temperature?: Nullable<{ Celsius?: Nullable<number> }>;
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
    Accuracy?: Nullable<{ Meters?: Nullable<number> }>;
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
}

export type LocationSource = 'GPS' | 'WiFi' | 'Cellular';

export interface PaxafeLocation extends PaxafeBase {
  latitude: number;
  longitude: number;
  location_accuracy: number | null;
  location_accuracy_category: null;
  location_source: LocationSource | null;
  address: { full_address: string | null };
  battery_level: number | null;
  cellular_dbm: number | null;
  wifi_access_points: number | null;
}
