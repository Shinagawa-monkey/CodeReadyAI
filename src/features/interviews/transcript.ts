import { InterviewTranscriptMessage } from "@/drizzle/schema"
import z from "zod"

export const transcriptSchema = z
  .array(z.object({ isUser: z.boolean(), text: z.string().max(20_000) }))
  .max(500)

export const durationSchema = z.string().regex(/^\d{2}:\d{2}:\d{2}$/)

// Shape used by <CondensedMessages />
export function toCondensedMessages(transcript: InterviewTranscriptMessage[]) {
  return transcript
    .map(message => ({ isUser: message.isUser, content: [message.text.trim()] }))
    .filter(message => message.content[0].length > 0)
}

export function formatDuration(totalSeconds: number) {
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = Math.floor(totalSeconds % 60)
  return [hours, minutes, seconds].map(n => n.toString().padStart(2, "0")).join(":")
}
