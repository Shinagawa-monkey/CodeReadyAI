"use server"

import { db } from "@/drizzle/db"
import { and, eq } from "drizzle-orm"
import { getCurrentUser } from "@/services/clerk/lib/getCurrentUser"
import { cacheTag } from "next/dist/server/use-cache/cache-tag"
import { getJobInfoIdTag } from "../jobInfos/dbCache"
import { insertInterview, updateInterview as updateInterviewDb } from "./db"
import { InterviewTable, JobInfoTable } from "@/drizzle/schema"
import { getInterviewIdTag } from "./dataCache"
import { canCreateInterview } from "./permissions"
import { PLAN_LIMIT_MESSAGE, RATE_LIMIT_MESSAGE } from "@/lib/errorToast"
import arcjet, { tokenBucket, request } from "@arcjet/next"
import { env } from "@/data/env/server"
import { generateAiInterviewFeedback } from "@/services/ai/interviews"
import { createInterviewToken } from "@/services/geminiLive/token"
import { durationSchema, transcriptSchema } from "./transcript"
import { InterviewTranscriptMessage } from "@/drizzle/schema"
import z from "zod"


const aj = arcjet({
  characteristics: ["userId"],
  key: env.ARCJET_KEY,
  rules: [
    tokenBucket({ // everyday user can make 4 interviews up to 12, but never more once the bucket of 12 runs out
      capacity: 12,
      refillRate: 4,
      interval: "1d",
      mode: "LIVE"
    })
  ]
}) // not the best practice to run arcjet on every request - used in middleware for every request and here for interview creation, but not a lot of interviews will be created so it's ok

export async function createInterview({ jobInfoId }: { jobInfoId: string }): Promise<{ error: true; message: string } | { error: false; id: string; token: string }> {
  const { userId, user } = await getCurrentUser({ allData: true })
  if (userId == null || user == null) {
    return {
      error: true,
      message: "You don't have permission to do this",
    }
  }

  // Permissions
  if (!(await canCreateInterview())) {
    return {
      error: true,
      message: PLAN_LIMIT_MESSAGE,
    }
  }

  // Rate limit
  const decision = await aj.protect(await request(), { userId, requested: 1 }) // when user tries to create new interview it takes 1 tokes, userId is same name I specified in characteristics

  if (decision.isDenied()) {
    return {
      error: true,
      message: RATE_LIMIT_MESSAGE,
    }
  }

  // Job Info
  const jobInfo = await getJobInfo(jobInfoId, userId)
  if (jobInfo == null) {
    return {
      error: true,
      message: "You don't have permission to do this",
    }
  }

  // Short-lived token the browser uses to talk to Gemini Live
  let token: string
  try {
    token = await createInterviewToken({ jobInfo, userName: user.name })
  } catch (error) {
    console.error("Failed to create Gemini Live token", error)
    return {
      error: true,
      message: "Couldn't reach the AI interviewer. Please try again later.",
    }
  }

  // Create interview in the db
  const interview = await insertInterview({ jobInfoId, duration: "00:00:00" })

  return { error: false, id: interview.id, token }
}

const updateInterviewSchema = z.object({
  transcript: transcriptSchema.optional(),
  duration: durationSchema.optional(),
})

export async function updateInterview(id: string, unsafeData: { transcript?: InterviewTranscriptMessage[], duration?: string }) {
  const { success, data } = updateInterviewSchema.safeParse(unsafeData)
  if (!success) {
    return {
      error: true,
      message: "Invalid interview data",
    }
  }

  const { userId } = await getCurrentUser()
  if (userId == null) {
    return {
      error: true,
      message: "You don't have permission to do this",
    }
  }

  const interview = await getInterview(id, userId)
  if (interview == null) {
    return {
      error: true,
      message: "You don't have permission to do this",
    }
  }

  await updateInterviewDb(id, data)

  return { error: false }
}

export async function generateInterviewFeedback(interviewId: string) {
  const { userId, user } = await getCurrentUser({ allData: true })
  if (userId == null || user == null) {
    return {
      error: true,
      message: "You don't have permission to do this",
    }
  }

  const interview = await getInterview(interviewId, userId)
  if (interview == null) {
    return {
      error: true,
      message: "You don't have permission to do this",
    }
  }

  if (interview.transcript == null || interview.transcript.length === 0) {
    return {
      error: true,
      message: "This interview has no transcript to give feedback on",
    }
  }

  const feedback = await generateAiInterviewFeedback({ transcript: interview.transcript, jobInfo: interview.jobInfo, userName: user.name })

  if (feedback == null) {
    return {
      error: true,
      message: "Failed to generate feedback",
    }
  }

  await updateInterviewDb(interviewId, { feedback })

  return { error: false }
}

async function getJobInfo(id: string, userId: string) {
  "use cache"
  cacheTag(getJobInfoIdTag(id))

  return db.query.JobInfoTable.findFirst({
    where: and(eq(JobInfoTable.id, id), eq(JobInfoTable.userId, userId)),
  })
}

async function getInterview(id: string, userId: string) {
  "use cache"
  cacheTag(getInterviewIdTag(id))

  const interview = await db.query.InterviewTable.findFirst({
    where: eq(InterviewTable.id, id),
    with: { jobInfo: { columns: { id: true, userId: true, description: true, title: true, experienceLevel: true } } },
  })

  if (interview == null) return null

  cacheTag(getJobInfoIdTag(interview.jobInfo.id))

  if (interview.jobInfo.userId !== userId) return null

  return interview
}