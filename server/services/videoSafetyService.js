import { config } from '../config.js';

/**
 * Pluggable Video Safety Service hook (PRD §7.1–7.3).
 *
 * IMPORTANT: Peer-to-peer WebRTC does NOT expose video streams to server-side AI.
 * This service honestly reports `active: false` until an SFU / frame-sampling
 * media pipeline is deployed and legally reviewed. Never advertise video AI
 * monitoring as active while this returns `active: false`.
 */
export function getVideoSafetyStatus() {
  return {
    active: config.videoAiModerationActive,
    mode: 'not_enabled_in_sandbox',
    ageRiskModelActive: false,
    visualModerationActive: false,
    defaultRecording: false,
    disclosure:
      'Server-side AI video moderation is NOT active in this environment. Video uses direct WebRTC/TURN relay with no default recording. Do not enable unreviewed public video monitoring claims.',
  };
}

export async function analyzeVideoFrameSignal() {
  return {
    processed: false,
    reason: 'video_ai_pipeline_not_deployed',
    riskLevel: 'low',
    reasons: [],
  };
}
