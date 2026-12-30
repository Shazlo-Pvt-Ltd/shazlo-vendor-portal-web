import { Accordion, AccordionDetails, AccordionSummary, Box, Button, Link, Stack, Typography } from '@mui/material'
import { PageHeader, SectionCard } from '@shazlo/ui'
import { ChevronDown, Copy } from 'lucide-react'
import { useState } from 'react'
import { Link as RouterLink } from 'react-router'
import { paths } from '../../app/paths'
import { SUPPORT_EMAIL } from '../../config/support'
import { helpCopy as copy } from '../../copy/misc'
import { useSession } from '../../session/AuthProvider'
import { touch } from '../store/topics/controls'

interface Answer {
  question: string
  answer: string
  link?: { to: string; label: string }
}

export default function Help() {
  const owner = useSession().role === 'owner'
  const answers: Answer[] = [
    { ...copy.reviewTime, link: { to: paths.review, label: copy.links.review } },
    { ...copy.sentBack, link: { to: paths.review, label: copy.links.review } },
    { ...copy.photos, link: { to: paths.products, label: copy.links.products } },
    { ...copy.commission, link: { to: `${paths.storeDetails}#commission`, label: copy.commission.link } },
    {
      question: copy.paid.question,
      answer: owner ? copy.paid.owner : copy.paid.staff,
      // Payouts is the owner's page.
      link: owner ? { to: paths.payouts, label: copy.links.payouts } : undefined,
    },
  ]
  return (
    <>
      <PageHeader title={copy.title} subtitle={copy.subtitle} />
      <Stack spacing={3} sx={{ maxWidth: 720 }}>
        <SectionCard title={copy.questionsTitle}>
          {answers.map(({ question, answer, link }, i) => (
            <Accordion key={question} disableGutters elevation={0} square slotProps={{ heading: { component: 'h3' } }}>
              <AccordionSummary id={`help-${i}`} aria-controls={`help-${i}-answer`} expandIcon={<ChevronDown size={20} aria-hidden />} sx={{ px: 0, ...touch }}>
                <Typography variant="body1">{question}</Typography>
              </AccordionSummary>
              <AccordionDetails id={`help-${i}-answer`} sx={{ px: 0 }}>
                <Typography variant="body2" color="textSecondary">
                  {answer}
                </Typography>
                {link && (
                  <Link component={RouterLink} to={link.to} sx={{ display: 'inline-flex', alignItems: 'center', minHeight: 44 }}>
                    {link.label}
                  </Link>
                )}
              </AccordionDetails>
            </Accordion>
          ))}
        </SectionCard>
        <Contact />
      </Stack>
    </>
  )
}

// A phone with no mail app does nothing on an email link, so the address is also text to copy.
function Contact() {
  const [said, setSaid] = useState('')
  const copyAddress = async () => {
    // Emptied first, so a second press is announced again.
    setSaid('')
    try {
      await navigator.clipboard.writeText(SUPPORT_EMAIL)
      setSaid(copy.contact.copied)
    } catch {
      setSaid(copy.contact.copyFailed)
    }
  }
  return (
    <SectionCard title={copy.contact.title}>
      <Typography variant="body2" color="textSecondary">
        {copy.contact.body}
      </Typography>
      <Typography variant="body1" sx={{ my: 1, userSelect: 'all', overflowWrap: 'anywhere' }}>
        {SUPPORT_EMAIL}
      </Typography>
      <Stack direction="row" spacing={1.5} useFlexGap sx={{ flexWrap: 'wrap' }}>
        <Button variant="contained" onClick={() => void copyAddress()} startIcon={<Copy size={18} aria-hidden />} sx={touch}>
          {copy.contact.copy}
        </Button>
        <Button variant="outlined" href={`mailto:${SUPPORT_EMAIL}`} sx={touch}>
          {copy.contact.email}
        </Button>
      </Stack>
      <Box role="status" sx={{ mt: 1 }}>
        <Typography variant="body2" color="textSecondary">
          {said}
        </Typography>
      </Box>
    </SectionCard>
  )
}
