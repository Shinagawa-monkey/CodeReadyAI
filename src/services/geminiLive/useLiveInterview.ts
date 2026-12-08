"use client"

import { GoogleGenAI, Modality, type LiveServerMessage, type Session } from "@google/genai"
import { useCallback, useEffect, useRef, useState } from "react"
import type { InterviewTranscriptMessage } from "@/drizzle/schema"
import {
  GEMINI_LIVE_API_VERSION,
  GEMINI_LIVE_MODEL,
  INTERVIEW_START_MESSAGE,
  MAX_INTERVIEW_SECONDS,
} from "./config"

export type LiveInterviewStatus = "idle" | "connecting" | "live" | "ended"

export type LiveInterviewResult = {
  connected: boolean // false if the call never got through
  transcript: InterviewTranscriptMessage[]
  durationSeconds: number
  error?: string
}

const OUTPUT_SAMPLE_RATE = 24_000 // Gemini Live always answers with 24kHz 16-bit PCM
const LEVEL_BARS = 24

// Runs on the audio thread: turns microphone samples into 16-bit PCM chunks of ~100ms
const CAPTURE_WORKLET = `
class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.buffer = new Int16Array(Math.round(sampleRate / 10))
    this.length = 0
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0]
    if (channel) {
      for (let i = 0; i < channel.length; i++) {
        const s = Math.max(-1, Math.min(1, channel[i]))
        this.buffer[this.length++] = s < 0 ? s * 0x8000 : s * 0x7fff
        if (this.length === this.buffer.length) {
          this.port.postMessage(this.buffer.buffer.slice(0))
          this.length = 0
        }
      }
    }
    return true
  }
}
registerProcessor("pcm-capture", PcmCapture)
`

type Call = {
  session: Session | null
  stream: MediaStream
  inputContext: AudioContext
  outputContext: AudioContext
  micAnalyser: AnalyserNode
  speakerAnalyser: AnalyserNode
  playing: Set<AudioBufferSourceNode>
  nextPlayTime: number
  opened: boolean
  finished: boolean
  timerId?: ReturnType<typeof setInterval>
  levelsFrame?: number
}

export function useLiveInterview({ onEnd }: { onEnd: (result: LiveInterviewResult) => void }) {
  const [status, setStatus] = useState<LiveInterviewStatus>("idle")
  const [transcript, setTranscript] = useState<InterviewTranscriptMessage[]>([])
  const [durationSeconds, setDurationSeconds] = useState(0)
  const [isMuted, setIsMuted] = useState(false)
  const [micLevels, setMicLevels] = useState<number[]>(() => new Array(LEVEL_BARS).fill(0))
  const [speakerLevel, setSpeakerLevel] = useState(0)

  const callRef = useRef<Call | null>(null)
  const transcriptRef = useRef<InterviewTranscriptMessage[]>([])
  const durationRef = useRef(0)
  const mutedRef = useRef(false)
  const onEndRef = useRef(onEnd)
  useEffect(() => {
    onEndRef.current = onEnd
  }, [onEnd])

  // Latest values, for saving progress while the call is running
  const getSnapshot = useCallback(
    () => ({ transcript: transcriptRef.current, durationSeconds: durationRef.current }),
    []
  )

  const appendTranscript = useCallback((isUser: boolean, text: string) => {
    const messages = transcriptRef.current
    const last = messages.at(-1)
    const next =
      last != null && last.isUser === isUser
        ? [...messages.slice(0, -1), { isUser, text: last.text + text }]
        : [...messages, { isUser, text }]
    transcriptRef.current = next
    setTranscript(next)
  }, [])

  const stopPlayback = useCallback(() => {
    const call = callRef.current
    if (call == null) return
    call.playing.forEach(source => source.stop())
    call.playing.clear()
    call.nextPlayTime = 0
  }, [])

  // Releases the mic, audio and connection. Calls onEnd once, unless the component is unmounting.
  const finish = useCallback((error?: string, notify = true) => {
    const call = callRef.current
    if (call == null || call.finished) return
    call.finished = true
    callRef.current = null

    clearInterval(call.timerId)
    if (call.levelsFrame != null) cancelAnimationFrame(call.levelsFrame)
    call.playing.forEach(source => source.stop())
    call.stream.getTracks().forEach(track => track.stop())
    call.session?.close()
    void call.inputContext.close()
    void call.outputContext.close()

    if (!notify) return
    setStatus(call.opened ? "ended" : "idle")
    onEndRef.current({
      connected: call.opened,
      transcript: transcriptRef.current,
      durationSeconds: durationRef.current,
      error,
    })
  }, [])

  const handleMessage = useCallback(
    (message: LiveServerMessage) => {
      const call = callRef.current
      if (call == null) return
      const content = message.serverContent

      if (content?.interrupted) stopPlayback() // the candidate started talking over the interviewer

      for (const part of content?.modelTurn?.parts ?? []) {
        const audio = part.inlineData
        if (audio?.data != null && audio.mimeType?.startsWith("audio/")) {
          playPcm(call, audio.data)
        }
      }

      if (content?.inputTranscription?.text) appendTranscript(true, content.inputTranscription.text)
      if (content?.outputTranscription?.text) appendTranscript(false, content.outputTranscription.text)

      // Google is about to close the connection, so end the interview cleanly
      if (message.goAway != null) finish()
    },
    [appendTranscript, finish, stopPlayback]
  )

  const start = useCallback(
    async (getToken: () => Promise<string | null>) => {
      if (callRef.current != null) return

      transcriptRef.current = []
      durationRef.current = 0
      mutedRef.current = false
      setTranscript([])
      setDurationSeconds(0)
      setIsMuted(false)
      setStatus("connecting")

      // Ask for the microphone first, while we still have the user's click
      let stream: MediaStream
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        })
      } catch {
        setStatus("idle")
        onEndRef.current({
          connected: false,
          transcript: [],
          durationSeconds: 0,
          error: "Please allow microphone access to start the interview.",
        })
        return
      }

      const inputContext = new AudioContext()
      const outputContext = new AudioContext({ sampleRate: OUTPUT_SAMPLE_RATE })
      const micAnalyser = inputContext.createAnalyser()
      micAnalyser.fftSize = 64
      const speakerAnalyser = outputContext.createAnalyser()
      speakerAnalyser.fftSize = 64
      speakerAnalyser.connect(outputContext.destination)

      const call: Call = {
        session: null,
        stream,
        inputContext,
        outputContext,
        micAnalyser,
        speakerAnalyser,
        playing: new Set(),
        nextPlayTime: 0,
        opened: false,
        finished: false,
      }
      callRef.current = call

      try {
        const workletUrl = URL.createObjectURL(
          new Blob([CAPTURE_WORKLET], { type: "application/javascript" })
        )
        await inputContext.audioWorklet.addModule(workletUrl)
        URL.revokeObjectURL(workletUrl)

        const micSource = inputContext.createMediaStreamSource(stream)
        const capture = new AudioWorkletNode(inputContext, "pcm-capture")
        micSource.connect(micAnalyser)
        micSource.connect(capture)
        capture.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
          if (!call.opened || call.finished || mutedRef.current) return
          call.session?.sendRealtimeInput({
            audio: {
              data: arrayBufferToBase64(event.data),
              mimeType: `audio/pcm;rate=${inputContext.sampleRate}`,
            },
          })
        }

        const token = await getToken()
        if (call.finished) return // the page was closed while waiting
        if (token == null) {
          // getToken already showed its own error
          finish(undefined, false)
          setStatus("idle")
          return
        }

        const ai = new GoogleGenAI({
          apiKey: token,
          httpOptions: { apiVersion: GEMINI_LIVE_API_VERSION },
        })
        call.session = await ai.live.connect({
          model: GEMINI_LIVE_MODEL,
          config: {
            responseModalities: [Modality.AUDIO],
            inputAudioTranscription: {},
            outputAudioTranscription: {},
          },
          callbacks: {
            onopen: () => {
              call.opened = true
            },
            onmessage: handleMessage,
            onerror: event => {
              console.error("Gemini Live error", event)
              finish(event.message || "The interview connection failed.")
            },
            onclose: event => {
              finish(event.code === 1000 ? undefined : event.reason || "The interview connection closed.")
            },
          },
        })
        if (call.finished) {
          call.session.close()
          return
        }

        // Ask the interviewer to speak first
        call.session.sendClientContent({
          turns: [{ role: "user", parts: [{ text: INTERVIEW_START_MESSAGE }] }],
          turnComplete: true,
        })
        await Promise.all([inputContext.resume(), outputContext.resume()])
        setStatus("live")

        call.timerId = setInterval(() => {
          durationRef.current += 1
          setDurationSeconds(durationRef.current)
          if (durationRef.current >= MAX_INTERVIEW_SECONDS) finish()
        }, 1000)

        trackLevels(call, setMicLevels, setSpeakerLevel)
      } catch (error) {
        console.error("Failed to start the interview", error)
        finish(error instanceof Error ? error.message : "Failed to start the interview.")
      }
    },
    [finish, handleMessage]
  )

  const end = useCallback(() => finish(), [finish])

  const toggleMute = useCallback(() => {
    mutedRef.current = !mutedRef.current
    setIsMuted(mutedRef.current)
    // Tell Gemini the candidate stopped talking, so it doesn't wait for more audio
    if (mutedRef.current) callRef.current?.session?.sendRealtimeInput({ audioStreamEnd: true })
  }, [])

  // Leaving the page hangs up
  useEffect(() => () => finish(undefined, false), [finish])

  return {
    status,
    transcript,
    durationSeconds,
    isMuted,
    micLevels,
    speakerLevel,
    start,
    end,
    toggleMute,
    getSnapshot,
  }
}

function playPcm(call: Call, base64: string) {
  const pcm = base64ToInt16(base64)
  if (pcm.length === 0) return

  const buffer = call.outputContext.createBuffer(1, pcm.length, OUTPUT_SAMPLE_RATE)
  const channel = buffer.getChannelData(0)
  for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 0x8000

  const source = call.outputContext.createBufferSource()
  source.buffer = buffer
  source.connect(call.speakerAnalyser)

  // Queue chunks back to back so the voice plays smoothly
  const startAt = Math.max(call.outputContext.currentTime, call.nextPlayTime)
  source.start(startAt)
  call.nextPlayTime = startAt + buffer.duration
  call.playing.add(source)
  source.onended = () => call.playing.delete(source)
}

// Updates the mic bars and the speaking animation about 20 times a second
function trackLevels(
  call: Call,
  setMicLevels: (levels: number[]) => void,
  setSpeakerLevel: (level: number) => void
) {
  const mic = new Uint8Array(call.micAnalyser.frequencyBinCount)
  const speaker = new Uint8Array(call.speakerAnalyser.frequencyBinCount)
  let lastUpdate = 0

  const tick = (time: number) => {
    if (call.finished) return
    if (time - lastUpdate > 50) {
      lastUpdate = time
      call.micAnalyser.getByteFrequencyData(mic)
      call.speakerAnalyser.getByteFrequencyData(speaker)
      // Same 0-4 scale the visualizer was built for
      setMicLevels(Array.from(mic.slice(0, LEVEL_BARS), value => (value / 255) * 4))
      setSpeakerLevel((Math.max(...speaker) / 255) * 4)
    }
    call.levelsFrame = requestAnimationFrame(tick)
  }
  call.levelsFrame = requestAnimationFrame(tick)
}

function arrayBufferToBase64(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer)
  let binary = ""
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function base64ToInt16(base64: string) {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length - (binary.length % 2))
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i)
  return new Int16Array(bytes.buffer)
}
