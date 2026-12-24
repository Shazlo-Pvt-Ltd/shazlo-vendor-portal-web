import { IconButton, InputAdornment, TextField, type TextFieldProps } from '@mui/material'
import { Eye, EyeOff } from 'lucide-react'
import { useState } from 'react'

type Props = Omit<TextFieldProps, 'type' | 'autoComplete'> & {
  /**
   * `current` for signing in or confirming the old password; `new` when choosing one (signup, set
   * and change password). The browser's password manager relies on the right value.
   */
  purpose: 'current' | 'new'
}

/**
 * The only way to render a password input. It sets the right `autocomplete`, switches off
 * autocapitalisation and spell-checking, lets the user show what they typed (Build 2's eye icon, a
 * toggle that is announced as pressed) and never blocks pasting, which password managers rely on.
 */
export function PasswordField({ purpose, slotProps, ...rest }: Props) {
  const [visible, setVisible] = useState(false)
  return (
    <TextField
      {...rest}
      type={visible ? 'text' : 'password'}
      autoComplete={purpose === 'new' ? 'new-password' : 'current-password'}
      slotProps={{
        ...slotProps,
        input: {
          ...(slotProps?.input as object),
          endAdornment: (
            <InputAdornment position="end">
              <IconButton
                type="button"
                edge="end"
                aria-pressed={visible}
                aria-label={visible ? 'Hide password' : 'Show password'}
                onClick={() => setVisible((current) => !current)}
                // 44 px to tap on phones; the margin keeps the eye where it was.
                sx={{ width: { xs: 44, sm: 34 }, height: { xs: 44, sm: 34 }, '&.MuiIconButton-edgeEnd': { mr: { xs: '-17px', sm: '-12px' } } }}
              >
                {visible ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
              </IconButton>
            </InputAdornment>
          ),
        },
        htmlInput: { autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false, ...(slotProps?.htmlInput as object) },
      }}
    />
  )
}
