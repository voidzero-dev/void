<script setup lang="ts">
import { Link, Form, useForm } from '@void/vue';
import { useAgentTool, useFormTool } from '@void/webmcp/vue';
import type { Props } from './index.server.ts';

const props = defineProps<Props>();

const form = useForm('/users', { name: '', email: '' });
useFormTool(form, {
  name: 'add_user',
  description: 'Add a person to the user directory. Use when the user asks to add someone.',
});
useAgentTool({
  name: 'list_users',
  description:
    'List the people in the user directory with their ids. Use to find a user before opening their page.',
  annotations: { readOnlyHint: true },
  execute: () => props.users,
});
</script>

<template>
  <div>
    <h1>Users</h1>

    <ul>
      <li v-for="user in users" :key="user.id">
        <Link :href="`/users/${user.id}`" prefetch="visible">{{ user.name }}</Link>
        ({{ user.email }})
      </li>
    </ul>

    <h2>Add User</h2>
    <Form :form="form">
      <div>
        <label>Name:</label>
        <input v-model="form.data.name" />
        <span v-if="form.errors.name" style="color: red">{{ form.errors.name }}</span>
      </div>
      <div>
        <label>Email:</label>
        <input v-model="form.data.email" />
        <span v-if="form.errors.email" style="color: red">{{ form.errors.email }}</span>
      </div>
      <button type="submit" :disabled="form.pending">
        {{ form.pending ? 'Saving...' : 'Add User' }}
      </button>
    </Form>
  </div>
</template>
