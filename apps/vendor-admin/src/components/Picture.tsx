import { Box, type BoxProps } from '@mui/material'
import { useState, type ReactNode } from 'react'

type Props = { src: string; alt: string; sx?: BoxProps['sx']; loading?: 'lazy'; fallback: ReactNode }

function Loaded({ src, alt, sx, loading, fallback }: Props) {
  const [failed, setFailed] = useState(false)
  return failed ? fallback : <Box component="img" src={src} alt={alt} loading={loading} onError={() => setFailed(true)} sx={sx} />
}

// A photo that may be gone (a deleted asset): `fallback` takes its place, so a reviewer is told
// instead of seeing an empty frame. A new address is tried again.
export function Picture(props: Props) {
  return <Loaded key={props.src} {...props} />
}
