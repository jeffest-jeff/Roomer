import { useQuery } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { format } from 'date-fns'
import { Check, ChevronDown } from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { buildingsApi } from '@/lib/api'

interface FloorSwitcherProps {
  buildingId: string
  buildingName: string
  currentFloorId: string
  currentFloorName: string
  /** Carried into the new floor's URL so switching floors keeps the chosen day. */
  date: Date
  /** Called before navigating, e.g. to close a desk panel from the old floor. */
  onSwitch?: () => void
}

/**
 * The floor name in the floor page's breadcrumb, as a dropdown listing every
 * floor in the same building. Falls back to plain text while the building's
 * floors load, or when the building has only this one floor.
 */
export function FloorSwitcher({
  buildingId,
  buildingName,
  currentFloorId,
  currentFloorName,
  date,
  onSwitch,
}: FloorSwitcherProps) {
  const navigate = useNavigate()
  // Same query key/shape the sidebar's building tree uses, so the two share
  // one cached request.
  const { data: building } = useQuery({
    queryKey: ['buildings', buildingId],
    queryFn: () => buildingsApi.get(buildingId),
    select: (res) => res.data,
  })
  const floors = building?.floors ?? []

  if (floors.length < 2) {
    return <span className="font-medium">{currentFloorName}</span>
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className="flex items-center gap-1 rounded-md px-1.5 py-0.5 -mx-1.5 font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`Floor: ${currentFloorName}. Change floor`}
      >
        {currentFloorName}
        <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-80 overflow-y-auto">
        <DropdownMenuLabel className="text-xs text-muted-foreground font-normal">{buildingName}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {floors.map((f) => (
          <DropdownMenuItem
            key={f.id}
            disabled={f.id === currentFloorId}
            onSelect={() => {
              onSwitch?.()
              navigate(`/floors/${f.id}?date=${format(date, 'yyyy-MM-dd')}`)
            }}
            className="gap-2"
          >
            <Check className={`h-3.5 w-3.5 ${f.id === currentFloorId ? 'opacity-100' : 'opacity-0'}`} />
            {f.name}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
