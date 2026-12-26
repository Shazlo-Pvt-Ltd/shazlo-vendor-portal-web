import { Box, Button, Divider, Link, Stack, Typography } from '@mui/material'
import { Banner } from '@shazlo/ui'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link as RouterLink, useLocation, useNavigate } from 'react-router'
import { ApiError } from '../../api/errors'
import { useVerifyEmail } from '../../api/queries'
import { paths } from '../../app/paths'
import { onboardingCopy } from '../../copy/onboarding'
import { PASSWORD_MAX } from '../../lib/account'
import { ignoreRepeatClick } from '../../lib/clicks'
import { failureOf } from '../../lib/failure'
import { linkToken } from '../../lib/linkToken'
import { PasswordField } from '../../security/PasswordField'
import { registerSensitiveReset } from '../../security/sensitiveState'
import { useCountdown } from '../../session/useCountdown'
import { AuthLayout, AuthTitle } from './AuthLayout'
import { ResendEmail } from './ResendEmail'
import { WaitBanner } from './WaitBanner'

const copy = onboardingCopy.verify

type State = 'form' | 'confirmed' | 'noLink'

// The answers that mean "the password or the link is no good": the API does not say which.
const isRefused = (error: unknown) => error instanceof ApiError && [400, 404, 422].includes(error.status)

/**
 * The page the emailed link opens: `/verify-email#token=…` (main's VerifyEmailPage). The token is
 * read once into memory and removed from the address bar and the history. Opening the page sends
 * nothing: anyone can sign up with someone else's address, so the email counts as confirmed only
 * with the password chosen at sign-up. Confirmed: sign in. Refused: try again, sign in if it was
 * confirmed before, ask for a new link or reset the password.
 */
export default function VerifyEmail() {
  const location = useLocation()
  const navigate = useNavigate()
  const [token] = useState(() => linkToken(location))
  const [state, setState] = useState<State>(token === '' ? 'noLink' : 'form')
  const [password, setPassword] = useState('')
  const [fieldError, setFieldError] = useState<string | null>(null)
  const [refused, setRefused] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const sending = useRef(false)
  const input = useRef<HTMLInputElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const verify = useVerifyEmail()
  const wait = useCountdown()

  useEffect(() => {
    // The token is a credential until it is spent: out of the address bar and the history at once.
    if (location.hash !== '' || location.search !== '') void navigate(location.pathname, { replace: true })
    // Once per page load.
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // A typed password never outlives the session.
  useEffect(() => registerSensitiveReset(() => setPassword('')), [])

  useEffect(() => {
    if (state !== 'form') heading.current?.focus()
  }, [state])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (sending.current || wait.active) return
    setFailure(null)
    if (password === '') {
      setFieldError(copy.passwordRequired)
      input.current?.focus()
      return
    }
    sending.current = true
    try {
      await verify.mutateAsync({ token, password })
      setPassword('')
      setState('confirmed')
    } catch (error) {
      if (isRefused(error)) {
        setPassword('')
        setRefused(true)
        setFieldError(copy.refused)
        input.current?.focus()
      } else {
        const { message, retryAfter } = failureOf(error)
        if (retryAfter) wait.start(retryAfter)
        else setFailure(message)
      }
    } finally {
      sending.current = false
      // A finished call keeps no copy of the token and the password.
      verify.reset()
    }
  }

  let body
  switch (state) {
    case 'form':
      body = (
        <>
          <AuthTitle title={copy.title} subtitle={copy.subtitle} />
          <Box component="form" noValidate onSubmit={(event) => void submit(event)} aria-label={copy.title}>
            <Stack spacing={2.5}>
              {failure && <Banner tone="error" title={failure} />}
              {wait.active && <WaitBanner seconds={wait.remaining} />}
              <PasswordField
                purpose="current"
                label={copy.password}
                name="password"
                inputRef={input}
                value={password}
                onChange={(event) => {
                  setPassword(event.target.value)
                  if (fieldError) setFieldError(null)
                }}
                error={fieldError !== null}
                helperText={fieldError ?? undefined}
                fullWidth
                sx={{ '& .MuiInputBase-input': { fontSize: '1rem' } }}
                slotProps={{ htmlInput: { maxLength: PASSWORD_MAX } }}
              />
              <Button type="submit" variant="contained" size="large" fullWidth disabled={verify.isPending || wait.active} onClick={ignoreRepeatClick} sx={{ minHeight: 44 }}>
                {verify.isPending ? copy.submitting : copy.submit}
              </Button>
            </Stack>
          </Box>
          {refused && (
            <Typography variant="body1" sx={{ mt: 2.5 }}>
              {copy.confirmedBefore}{' '}
              <Link component={RouterLink} to={paths.signIn}>
                {copy.confirmedLink}
              </Link>
              .
            </Typography>
          )}
          <Typography variant="body1" sx={{ mt: 2.5 }}>
            {copy.forgotBefore}{' '}
            <Link component={RouterLink} to={paths.forgotPassword}>
              {copy.forgotLink}
            </Link>
            {copy.forgotAfter}
          </Typography>
          {refused && (
            <Box sx={{ mt: 3 }}>
              <ResendEmail />
            </Box>
          )}
          <Divider sx={{ my: 3 }} />
          <Typography variant="body1">{copy.notYou}</Typography>
        </>
      )
      break
    case 'confirmed':
      body = (
        <>
          <AuthTitle headingRef={heading} title={copy.confirmedTitle} subtitle={copy.confirmedBody} />
          <Button variant="contained" size="large" fullWidth component={RouterLink} to={paths.signIn} sx={{ minHeight: 44 }}>
            {copy.signIn}
          </Button>
        </>
      )
      break
    case 'noLink':
      body = (
        <>
          <AuthTitle
            headingRef={heading}
            title={copy.invalidTitle}
            subtitle={
              <>
                {copy.invalidBody}{' '}
                <Link component={RouterLink} to={paths.signIn}>
                  {copy.invalidSignIn}
                </Link>
                {copy.invalidAfter}
              </>
            }
          />
          <ResendEmail primary />
        </>
      )
      break
  }

  return <AuthLayout>{body}</AuthLayout>
}
