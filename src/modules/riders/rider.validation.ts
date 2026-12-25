import { z } from "zod";

export const availabilitySchema = z.object({
  online: z.boolean()
}).strict();

export type AvailabilityInput = z.infer<typeof availabilitySchema>;
'@ | Set-Content -Encoding utf8 .\src\modules\riders\rider.validation.ts'