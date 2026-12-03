import { useRef } from 'react'
import { Upload, Image as ImageIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'

export function ImageUpload({
  label,
  hint,
  hasImage,
  imageUrl,
  onUpload,
  uploading,
  version,
}: {
  label: string
  hint: string
  hasImage: boolean
  imageUrl: string
  onUpload: (file: File) => void
  uploading: boolean
  /** Changes whenever the stored image changes (e.g. its storage path); used as the cache-buster. */
  version?: string
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  // Cache-bust with the stored image's version (its unique storage path), so
  // the preview changes exactly when the image does. A per-mount counter
  // reset to ?t=0 on every page load, so after a reload the browser reused
  // its cached copy of the *previous* image for up to the 5-minute max-age.
  const cacheBustedUrl = `${imageUrl}?t=${encodeURIComponent(version ?? '')}`
  return (
    <div>
      <Label className="text-xs">{label}</Label>
      <div className="flex items-center gap-3 mt-1.5">
        <div className="flex h-16 w-16 items-center justify-center overflow-hidden rounded-md border bg-muted">
          {hasImage ? (
            <img
              src={cacheBustedUrl}
              alt={label}
              className="max-h-full max-w-full object-contain"
            />
          ) : (
            <ImageIcon className="h-6 w-6 text-muted-foreground" />
          )}
        </div>
        <div className="flex flex-col gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 text-xs"
            disabled={uploading}
            onClick={() => inputRef.current?.click()}
          >
            <Upload className="mr-1.5 h-3.5 w-3.5" />
            {uploading ? 'Uploading…' : hasImage ? 'Replace' : 'Upload'}
          </Button>
          <p className="text-[11px] text-muted-foreground">{hint}</p>
        </div>
        <input
          ref={inputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) {
              onUpload(f)
              e.target.value = ''
            }
          }}
        />
      </div>
    </div>
  )
}
