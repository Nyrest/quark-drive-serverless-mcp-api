import { createFileRoute } from '@tanstack/react-router'
import { General } from '@/components/settings'
export const Route = createFileRoute('/settings')({ component: General })
