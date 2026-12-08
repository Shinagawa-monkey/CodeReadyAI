import { getCurrentUser } from "@/services/clerk/lib/getCurrentUser"
import { notFound } from "next/navigation"
import { cacheTag } from "next/dist/server/use-cache/cache-tag"
import { db } from "@/drizzle/db"
import { eq } from "drizzle-orm"
import { InterviewTable } from "@/drizzle/schema"
import { getInterviewIdTag } from "@/features/interviews/dataCache"
import { getJobInfoIdTag } from "@/features/jobInfos/dbCache"
import { BackLink } from "@/components/BackLink"
import { formatDateTime } from "@/lib/formatters"
import { SuspendedItem } from "@/components/SuspendedItem"
import { Skeleton, SkeletonButton } from "@/components/Skeleton"
import { Dialog, DialogTrigger, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { MarkdownRenderer } from "@/components/MarkdownRenderer"
import { Suspense, type ReactNode } from "react"
import { Loader2Icon } from "lucide-react"
import { CondensedMessages } from "@/features/interviews/components/CondensedMessages"
import { toCondensedMessages } from "@/features/interviews/transcript"
import { InterviewTranscriptMessage } from "@/drizzle/schema"
import { ActionButton } from "@/components/ui/action-button"
import { generateInterviewFeedback } from "@/features/interviews/actions"

export default async function InterviewPage({ params }: { params: Promise<{ jobInfoId: string; interviewId: string }> }) {
  const { jobInfoId, interviewId } = await params

  const interview = getCurrentUser().then(async ({ userId, redirectToSignIn }) => {
    if (userId == null) return redirectToSignIn()

    const interview = await getInterview(interviewId, userId)
    if (interview == null) return notFound()
    return interview
  }
  )

  return (
    <div className="container my-4 space-y-4">
      <BackLink href={`/app/job-infos/${jobInfoId}/interviews`}>All Interviews</BackLink>
      <div className="space-y-6">
        <div className="flex gap-2 justify-between">
          <div className="space-y-2 mb-6">
            <h1 className="text-3xl md:text-4xl">
              Interview:{" "}
              <SuspendedItem item={interview} fallback={<Skeleton className="w-48" />} result={i => formatDateTime(i.createdAt)} />
            </h1>
            <p className="text-muted-foreground">
              <SuspendedItem item={interview} fallback={<Skeleton className="w-24" />} result={i => i.duration} />
            </p>
          </div>
          <SuspendedItem
            item={interview}
            fallback={<SkeletonButton className="w-32" />}
            result={i =>
              // Feedback
              i.feedback == null ? (i.transcript == null || i.transcript.length === 0 ? null : <ActionButton action={generateInterviewFeedback.bind(null, i.id)}>Generate Feedback</ActionButton>) : (
                <Dialog>
                  <DialogTrigger asChild>
                    <Button>View Feedback</Button>
                  </DialogTrigger>
                  <DialogContent className="flex flex-col overflow-y-auto md:max-w-3xl lg:max-w-4xl max-h-[calc(100%-2rem)]">
                    <DialogTitle>Feedback</DialogTitle>
                    <MarkdownRenderer>{i.feedback}</MarkdownRenderer>
                  </DialogContent>
                </Dialog>
              )
            }
          />
        </div>
        <Suspense fallback={<Loader2Icon className="animate-spin size-24 mx-auto" />}>
          <Messages interview={interview} />
        </Suspense>
      </div>
    </div>
  )
}


async function Messages({ interview }: { interview: Promise<{ humeChatId: string | null, transcript: InterviewTranscriptMessage[] | null }> }) {
  const { user, redirectToSignIn } = await getCurrentUser({ allData: true })
  if (user == null) return redirectToSignIn()

  const { humeChatId, transcript } = await interview

  if (transcript == null) {
    return (
      <EmptyMessage>
        {humeChatId != null
          ? "This transcript is no longer available. It was stored with our previous voice provider, which has shut down."
          : "This interview didn't connect, so there is no transcript."}
      </EmptyMessage>
    )
  }

  const condensedMessages = toCondensedMessages(transcript)
  if (condensedMessages.length === 0) {
    return <EmptyMessage>Nothing was said during this interview.</EmptyMessage>
  }

  return (
    <CondensedMessages messages={condensedMessages} user={user} className="max-w-5xl mx-auto" />
  )
}

async function getInterview(id: string, userId: string) {
  "use cache"
  cacheTag(getInterviewIdTag(id))

  const interview = await db.query.InterviewTable.findFirst({
    where: eq(InterviewTable.id, id),
    with: { jobInfo: { columns: { id: true, userId: true } } },
  })

  if (interview == null) return null

  cacheTag(getJobInfoIdTag(interview.jobInfo.id))

  if (interview.jobInfo.userId !== userId) return null

  return interview
}

function EmptyMessage({ children }: { children: ReactNode }) {
  return <p className="text-center text-muted-foreground py-12">{children}</p>
}
