export interface SimulatorInfo {
  udid: string;
  name: string;
  state: string;
  runtime: string;
  booted: boolean;
}

export interface DeviceProbeResult {
  udid: string;
  foldable: boolean;
  dark: boolean;
}

export interface ExtensionSettings {
  port: number;
  shutdownOnClose: boolean;
  hideSimulatorApp: boolean;
}

export type OrientationValue =
  | 'portrait'
  | 'landscape-left'
  | 'portrait-upside-down'
  | 'landscape-right';

export type HingePose = 'closed' | 'open' | 'flat';

export type FaceIdResult = 'match' | 'nomatch';

export type WebviewToHostMessage =
  | { type: 'ready' }
  | { type: 'listSimulators'; paneId: string }
  | { type: 'probeDevice'; paneId: string; udid: string }
  | { type: 'boot'; paneId: string; udid: string }
  | { type: 'shutdown'; paneId: string; udid: string; refreshAfter?: boolean }
  | { type: 'rotateDevice'; paneId: string; udid: string; value: OrientationValue }
  | { type: 'setDark'; paneId: string; udid: string; dark: boolean }
  | { type: 'hinge'; paneId: string; udid: string; pose: HingePose }
  | { type: 'shake'; paneId: string; udid: string }
  | { type: 'faceId'; paneId: string; udid: string; result: FaceIdResult }
  | { type: 'saveScreenshot'; paneId: string; simName: string; pngBase64: string }
  | { type: 'toggleRecord'; paneId: string; udid: string; simName: string; start: boolean }
  | { type: 'pickAndInstallFiles'; paneId: string; udid: string }
  | {
      type: 'dropFiles';
      paneId: string;
      udid: string;
      files: Array<{ name: string; base64?: string }>;
    }
  | { type: 'paneSelected'; paneId: string; udid?: string }
  | { type: 'paneClosed'; paneId: string; udid?: string }
  | { type: 'updateSetting'; key: 'shutdownOnClose' | 'hideSimulatorApp'; value: boolean };

export type HostToWebviewMessage =
  | { type: 'serverState'; ready: boolean; port: number; error?: string; settings: ExtensionSettings }
  | { type: 'settingsUpdated'; settings: ExtensionSettings }
  | { type: 'simulators'; paneId: string; simulators: SimulatorInfo[]; error?: string }
  | { type: 'deviceProbe'; paneId: string; probe: DeviceProbeResult }
  | { type: 'reconnectStream'; paneId: string; udid: string }
  | { type: 'recordingState'; paneId: string; recording: boolean }
  | { type: 'notice'; paneId: string; text: string }
  | { type: 'paneStatus'; paneId: string; text: string }
  | { type: 'refreshAll' };
