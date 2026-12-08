import type { Options as SimplePeerOptions } from 'simple-peer'
import type { Socket as SignalSocket, Instance } from '@gurupras/simple-signal-client'
import type { VolumeMeter } from './volume-meter.js'

export interface CustomSimplePeerOptions extends SimplePeerOptions {
  peerOpts?: {
    config?: RTCConfiguration;
    offerOptions?: RTCOfferOptions;
    answerOptions?: RTCAnswerOptions;
    trickle?: boolean;
  };
  requestTimeoutMS?: number;
  volumesEventInterval?: number;
  volumeMeter?: any; // Or a more specific type if available
}

// Interface for the wrapped socket for SimpleSignalClient
export interface WrappedSignalSocket extends SignalSocket {
  listeners: Map<string, Set<(...args: any[]) => void>>;
  close(): void;
}

// Interface for the peer object from simple-signal-client, with our extensions
export interface Peer extends Instance {
  peerID: string;
  streamMap: Map<MediaStream, MediaStream>;
  metadata: Metadata;
  _remoteStreams: MediaStream[];
  send(data: string): Promise<void>; // simple-peer uses it like this
}

export interface Metadata {
  userIdentifier: string;
  type?: string;
  videoPaused?: boolean;
  audioPaused?: boolean;
}

export interface StreamInfo {
  peer?: Peer;
  type: string;
  stream: MediaStream;
  videoPaused?: boolean;
  audioPaused?: boolean;
  consumerVideoPaused?: boolean;
  consumerAudioPaused?: boolean;
  volumeMeter?: VolumeMeter;
  interval?: NodeJS.Timeout;
  destroy?: () => Promise<void>;
}

export interface RemoteStreamInfo {
  peer: Peer;
  type: string;
  stream: MediaStream;
  videoPaused: boolean;
  audioPaused: boolean;
  volume?: number;
}
