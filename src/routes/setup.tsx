import { createFileRoute } from '@tanstack/react-router'
import { Auth } from '@/components/auth'
export const Route = createFileRoute('/setup')({ component: () => <Auth setup /> })
