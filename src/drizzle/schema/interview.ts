import { jsonb, pgTable, uuid, varchar } from "drizzle-orm/pg-core";
import { id, createdAt, updatedAt } from '../schemaHelpers';
import { JobInfoTable } from './jobInfo';
import { relations } from "drizzle-orm";

// One entry per turn: everything the candidate or the interviewer said before the other person spoke
export type InterviewTranscriptMessage = { isUser: boolean; text: string }

export const InterviewTable = pgTable('interviews', {
    id,
    jobInfoId: uuid().references(() => JobInfoTable.id, { onDelete: 'cascade' })
        .notNull(),
    duration: varchar().notNull(), //lib I use for the duration needs to be a string
    humeChatId: varchar(), // only set on old interviews from before Hume EVI shut down (Nov 2026); their transcripts are gone
    transcript: jsonb().$type<InterviewTranscriptMessage[]>(), // null until the voice call connects, so unstarted interviews stay hidden
    feedback: varchar(), //feedback from the interview only if user asks for it so can be null
    createdAt,
    updatedAt
}) // for AI to know what to ask without repeating the same question

export const interviewRelations = relations(InterviewTable, ({ one }) => ({
    jobInfo: one(JobInfoTable, {
        fields: [InterviewTable.jobInfoId],
        references: [JobInfoTable.id],
    })
}))
