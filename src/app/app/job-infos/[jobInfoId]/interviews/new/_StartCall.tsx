"use client"
import { JobInfoTable } from "@/drizzle/schema"
import { Button } from "@/components/ui/button"
import { Loader2Icon, MicIcon, MicOffIcon, PhoneOffIcon } from "lucide-react"
import { useEffect, useRef } from "react"
import { CondensedMessages } from "@/features/interviews/components/CondensedMessages"
import { createInterview, updateInterview } from "@/features/interviews/actions"
import { formatDuration, toCondensedMessages } from "@/features/interviews/transcript"
import { errorToast } from "@/lib/errorToast"
import { useRouter } from "next/navigation"
import { useLiveInterview, type LiveInterviewResult } from "@/services/geminiLive/useLiveInterview"

export function StartCall({ jobInfo, user }: {
  jobInfo: Pick<typeof JobInfoTable.$inferSelect, "id" | "title" | "description" | "experienceLevel">, user: { name: string, imageURL: string }
}) {
  const interviewIdRef = useRef<string | null>(null) // the interview is created in the db right before connecting
  const router = useRouter()

  async function handleEnd({ connected, transcript, durationSeconds, error }: LiveInterviewResult) {
    const interviewId = interviewIdRef.current
    interviewIdRef.current = null

    if (!connected) {
      // The call never got through, so the interview stays hidden and doesn't use up the user's limit
      errorToast(error ?? "Couldn't connect to the AI interviewer. Please try again.")
      return
    }
    if (interviewId == null) return

    if (error) errorToast(`The interview ended early: ${error}`)
    await updateInterview(interviewId, { transcript, duration: formatDuration(durationSeconds) })
    router.push(`/app/job-infos/${jobInfo.id}/interviews/${interviewId}`)
  }

  const { status, transcript, durationSeconds, isMuted, micLevels, speakerLevel, start, end, toggleMute, getSnapshot } = useLiveInterview({ onEnd: handleEnd })

  // Once connected, save an empty transcript so the interview counts as started
  useEffect(() => {
    if (status !== "live" || interviewIdRef.current == null) return
    updateInterview(interviewIdRef.current, { transcript: [] })
  }, [status])

  // Save progress every 10 seconds, so a closed tab doesn't lose the whole interview
  useEffect(() => {
    if (status !== "live") return
    const intervalId = setInterval(() => {
      const interviewId = interviewIdRef.current
      if (interviewId == null) return
      const snapshot = getSnapshot()
      updateInterview(interviewId, { transcript: snapshot.transcript, duration: formatDuration(snapshot.durationSeconds) })
    }, 10000)
    return () => clearInterval(intervalId)
  }, [status, getSnapshot])

  if (status === "idle") {
    return (
      <div className="flex justify-center items-center h-screen-header">
        <Button size="lg" onClick={() => start(async () => {
          // Create a new interview and get a short-lived token for the voice call
          const res = await createInterview({ jobInfoId: jobInfo.id })
          if (res.error) {
            errorToast(res.message)
            return null
          }
          interviewIdRef.current = res.id
          return res.token
        })}>
          Start Interview
        </Button>
      </div>
    )
  }

  if (status === "connecting" || status === "ended") { // App is connecting or redirecting the user to the next page
    return (
      <div className="h-screen-header flex items-center justify-center">
        <Loader2Icon className="animate-spin size-24" />
      </div>
    )
  }

  return (
    <div className="overflow-y-auto h-screen-header flex flex-col-reverse">
      {/* outer container with flex-col-reverse will always scroll down to the bottom of the container */}
      <div className="container py-6 flex flex-col items-center justify-end gap-4">
        <CondensedMessages messages={toCondensedMessages(transcript)} user={user} maxFft={speakerLevel} className="max-w-5xl" />
        <Controls
          isMuted={isMuted}
          onToggleMute={toggleMute}
          onEnd={end}
          micLevels={micLevels}
          duration={formatDuration(durationSeconds)}
        />
      </div>
    </div>
  )
}

function Controls({ isMuted, onToggleMute, onEnd, micLevels, duration }: {
  isMuted: boolean, onToggleMute: () => void, onEnd: () => void, micLevels: number[], duration: string
}) {
  return (
    <div className="flex gap-5 rounded border px-5 py-2 w-fit sticky bottom-6 bg-background items-center">
      <Button variant="ghost" size="icon" className="-mx-3" onClick={onToggleMute}>
        {isMuted ? <MicOffIcon className="text-destructive" /> : <MicIcon />}
        <span className="sr-only">{isMuted ? "Unmute" : "Mute"}</span>
      </Button>
      <div className="self-stretch">
        <FftVisualizer fft={isMuted ? micLevels.map(() => 0) : micLevels} />
      </div>
      <div className="text-sm text-muted-foreground tabular-nums">
        {/* tabular-nums: makes the numbers use a fixed-width font */}
        {duration}
      </div>
      <Button variant="ghost" size="icon" className="-mx-3" onClick={onEnd}>
        <PhoneOffIcon className="text-destructive" />
        <span className="sr-only">End Call</span>
      </Button>
    </div>
  )
}

function FftVisualizer({ fft }: { fft: number[] }) {
  return (
    <div className="flex gap-1 items-center h-full">
      {fft.map((value, index) => {
        const percent = (value / 4) * 100;
        return (
          <div key={index} className="min-h-0.5 bg-primary/75 w-0.5 rounded" style={{ height: `${percent < 10 ? 0 : percent}%` }} />
        )
      })
      }
    </div>
  )
}
