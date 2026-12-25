import { Fragment } from 'react'

/** An event's name, like `brand_profile.published`: in a narrow column it breaks after its dot. */
export const EventName = ({ name }: { name: string }) =>
  name.split('.').map((part, i, parts) => (
    <Fragment key={part}>
      {i > 0 && <wbr />}
      {i < parts.length - 1 ? `${part}.` : part}
    </Fragment>
  ))
