import { db } from "@/drizzle/db"
import { getJobInfoIdTag } from "@/features/jobInfos/dbCache"
import { getCurrentUser } from "@/services/clerk/lib/getCurrentUser"
import { and, eq } from "drizzle-orm"
import { cacheTag } from "next/dist/server/use-cache/cache-tag"
import { JobInfoTable, ResumeAnalysisTable } from "@/drizzle/schema"
import { canRunResumeAnalysis } from "@/features/resumeAnalyses/permissions"
import { PLAN_LIMIT_MESSAGE } from "@/lib/errorToast"
import { analyzeResumeForJob } from "@/services/ai/resumes/ai"

export async function POST(req: Request) {
  const { userId } = await getCurrentUser()

  if (userId == null) {
    return new Response("You are not logged in", { status: 401 })
  }

  const formData = await req.formData()
  const resumeFile = formData.get("resumeFile") as File
  const jobInfoId = formData.get("jobInfoId") as string

  // console.log("resumeFile", resumeFile, "jobInfoId", jobInfoId)

  if (!resumeFile || !jobInfoId) {
    return new Response("Invalid request", { status: 400 })
  }

  if (resumeFile.size > 10 * 1024 * 1024) {
    return new Response("File size exceeds 10MB limit", { status: 400 })
  }

  const allowedTypes = [
    "application/pdf",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "text/plain",
  ]

  if (!allowedTypes.includes(resumeFile.type)) {
    return new Response("Please upload a PDF, Word document, or text file", {
      status: 400,
    })
  }

  const jobInfo = await getJobInfo(jobInfoId, userId) // if the user tries to upload the resume for a job they don't have access to, they will get a 403 error
  if (jobInfo == null) {
    return new Response("You do not have permission to do this", {
      status: 403,
    })
  }

  if (!(await canRunResumeAnalysis())) {
    return new Response(PLAN_LIMIT_MESSAGE, { status: 403 })
  }

  // Track the resume analysis
  const [analysis] = await db
    .insert(ResumeAnalysisTable)
    .values({ userId, jobInfoId })
    .returning({ id: ResumeAnalysisTable.id })

  // If the AI call fails, give the user their analysis back
  let refunded = false
  const refund = async () => {
    if (refunded) return
    refunded = true
    await db
      .delete(ResumeAnalysisTable)
      .where(eq(ResumeAnalysisTable.id, analysis.id))
  }

  try {
    const res = await analyzeResumeForJob({
      resumeFile,
      jobInfo,
      onFailure: refund,
    })
    return res.toTextStreamResponse()
  } catch (error) {
    console.error("Resume analysis failed", error)
    await refund()
    return new Response("Resume analysis failed. Please try again.", {
      status: 500,
    })
  }
}

async function getJobInfo(id: string, userId: string) {
  "use cache"
  cacheTag(getJobInfoIdTag(id))

  return db.query.JobInfoTable.findFirst({
    where: and(eq(JobInfoTable.id, id), eq(JobInfoTable.userId, userId)),
  })
}