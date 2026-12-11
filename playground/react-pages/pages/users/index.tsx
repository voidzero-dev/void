import { Link, Form, useForm } from '@void/react';
import { useFormStatus } from 'react-dom';
import type { RouteUrl } from 'void/routes';
import type { Props } from './index.server.ts';

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending}>
      {pending ? 'Saving...' : 'Add User'}
    </button>
  );
}

export default function UsersPage({ users }: Props) {
  const form = useForm('/users', {
    name: '',
    email: '',
  });

  return (
    <div>
      <h1>Users</h1>

      <ul>
        {users.map((user) => (
          <li key={user.id}>
            <Link href={`/users/${user.id}`} prefetch="visible">
              {user.name}
            </Link>{' '}
            ({user.email})
          </li>
        ))}
      </ul>
      <p>
        {/* A routing.rewrites source, which typed routes don't list. */}
        <Link href={'/~1' as RouteUrl} prefetch="hover">
          Alice&apos;s profile
        </Link>
      </p>

      <h2>Add User</h2>
      <Form form={form}>
        <div>
          <label>Name:</label>
          <input
            name="name"
            value={form.data.name}
            onChange={(e) => form.setData('name', e.target.value)}
          />
          {form.errors.name && <span style={{ color: 'red' }}>{form.errors.name}</span>}
        </div>
        <div>
          <label>Email:</label>
          <input
            name="email"
            value={form.data.email}
            onChange={(e) => form.setData('email', e.target.value)}
          />
          {form.errors.email && <span style={{ color: 'red' }}>{form.errors.email}</span>}
        </div>
        <SubmitButton />
      </Form>
    </div>
  );
}
