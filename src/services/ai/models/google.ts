import { env } from "@/data/env/server"
import { createGoogleGenerativeAI } from "@ai-sdk/google"

export const google = createGoogleGenerativeAI({
  apiKey: env.GEMINI_API_KEY,
})

// Change the model here when Google retires one.
export const GEMINI_MODEL = "gemini-3.5-flash-lite"
