import { Router } from 'express';
import { requireAdmin } from '../../middleware/auth.js';
import { listCategories } from '../../services/categories.js';
import { listActiveUsers, listUsers } from '../../services/users.js';
import {
  createApp,
  deleteApp,
  getAppAccessUserIds,
  getAppById,
  listAllAppsForAdmin,
  reorderAppsInCategory,
  setAppAccess,
  setAppsActiveBulk,
  updateApp,
  type AppInput,
} from '../../services/apps.js';
import { getAdminStats } from '../../services/stats.js';
import { logSecurityEvent } from '../../services/securityLog.js';
import { toCsv } from '../../utils/csv.js';
import { summariseAccessChanges, summariseChanges } from '../../utils/diff.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import type { AppStatus, Visibility } from '../../types/index.js';

const DIFF_FIELDS = ['name', 'description', 'url', 'icon', 'category', 'status', 'visibility', 'notes', 'isActive'];

export const adminAppsRouter = Router();

adminAppsRouter.use(requireAdmin);

function parseAppInput(body: Record<string, unknown>): AppInput {
  const visibility: Visibility = body.visibility === 'restricted' ? 'restricted' : 'all';
  const status: AppStatus = body.status === 'beta' || body.status === 'internal' ? body.status : 'live';
  return {
    name: String(body.name ?? '').trim(),
    description: String(body.description ?? '').trim(),
    url: String(body.url ?? '').trim(),
    icon: String(body.icon ?? '🔧').trim() || '🔧',
    categoryId: Number(body.categoryId),
    status,
    notes: body.notes ? String(body.notes).trim() : null,
    visibility,
    isActive: body.isActive === 'on' || body.isActive === 'true',
  };
}

adminAppsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const [apps, categories, stats] = await Promise.all([
      listAllAppsForAdmin(),
      listCategories(),
      getAdminStats(),
    ]);
    res.render('admin/apps', { apps, categories, stats, toast: req.query.toast ?? null });
  }),
);

adminAppsRouter.get(
  '/export.csv',
  asyncHandler(async (_req, res) => {
    const apps = await listAllAppsForAdmin();
    const csv = toCsv(
      apps.map((a) => ({
        id: a.id,
        name: a.name,
        description: a.description,
        url: a.url,
        category: a.category_name,
        status: a.status,
        visibility: a.visibility,
        is_active: a.is_active,
        notes: a.notes ?? '',
        created_at: a.created_at.toISOString(),
      })),
      ['id', 'name', 'description', 'url', 'category', 'status', 'visibility', 'is_active', 'notes', 'created_at'],
    );
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="apps.csv"');
    res.send(csv);
  }),
);

adminAppsRouter.get(
  '/new',
  asyncHandler(async (_req, res) => {
    const categories = await listCategories();
    const users = await listActiveUsers();
    res.render('admin/appForm', { app: null, categories, users, grantedUserIds: [] });
  }),
);

adminAppsRouter.post(
  '/',
  asyncHandler(async (req, res) => {
    const input = parseAppInput(req.body);
    const app = await createApp(input);

    let details: string | null = null;
    if (input.visibility === 'restricted') {
      const userIds = normaliseUserIds(req.body.userIds);
      await setAppAccess(app.id, userIds);
      details = ['visibility: restricted', await describeAccessChanges([], userIds)].filter(Boolean).join('; ');
    }

    await logSecurityEvent('app_created', res.locals.currentUser!.id, app.name, req.ip ?? null, details);
    res.redirect('/admin/apps?toast=App created');
  }),
);

adminAppsRouter.get(
  '/:id/edit',
  asyncHandler(async (req, res) => {
    const app = await getAppById(Number(req.params.id));
    if (!app) {
      res.status(404).send('Not found');
      return;
    }
    const categories = await listCategories();
    const users = await listActiveUsers();
    const grantedUserIds = app.visibility === 'restricted' ? await getAppAccessUserIds(app.id) : [];
    res.render('admin/appForm', { app, categories, users, grantedUserIds });
  }),
);

adminAppsRouter.post(
  '/bulk',
  asyncHandler(async (req, res) => {
    const appIds = Array.isArray(req.body.appIds)
      ? req.body.appIds.map((id: unknown) => Number(id)).filter((id: number) => Number.isInteger(id))
      : [];
    const action = req.body.action;

    if (appIds.length === 0 || (action !== 'activate' && action !== 'deactivate')) {
      res.status(400).json({ error: 'appIds (non-empty) and action ("activate" | "deactivate") are required' });
      return;
    }

    await setAppsActiveBulk(appIds, action === 'activate');
    await logSecurityEvent(
      'app_updated',
      res.locals.currentUser!.id,
      `${appIds.length} app(s)`,
      req.ip ?? null,
      `Bulk ${action}d: app ids ${appIds.join(', ')}`,
    );
    res.json({ ok: true });
  }),
);

adminAppsRouter.post(
  '/reorder',
  asyncHandler(async (req, res) => {
    const categoryId = Number(req.body.categoryId);
    const orderedIds = req.body.orderedIds;
    if (!Array.isArray(orderedIds) || !orderedIds.every((id) => Number.isInteger(Number(id)))) {
      res.status(400).json({ error: 'orderedIds must be an array' });
      return;
    }
    await reorderAppsInCategory(
      categoryId,
      orderedIds.map((id) => Number(id)),
    );
    res.json({ ok: true });
  }),
);

adminAppsRouter.post(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const [before, beforeAccess] = await Promise.all([getAppById(id), getAppAccessUserIds(id)]);
    const input = parseAppInput(req.body);
    // Access rows only apply to restricted apps; switching to `all` clears them.
    const afterAccess = input.visibility === 'restricted' ? normaliseUserIds(req.body.userIds) : [];
    await updateApp(id, input);
    await setAppAccess(id, afterAccess);
    // Re-read so the diff can show the new category by name, not by id.
    const after = await getAppById(id);

    const fieldChanges =
      before && after
        ? summariseChanges(
            {
              name: before.name,
              description: before.description,
              url: before.url,
              icon: before.icon,
              category: before.category_name,
              status: before.status,
              visibility: before.visibility,
              notes: before.notes,
              isActive: before.is_active,
            },
            {
              name: after.name,
              description: after.description,
              url: after.url,
              icon: after.icon,
              category: after.category_name,
              status: after.status,
              visibility: after.visibility,
              notes: after.notes,
              isActive: after.is_active,
            },
            DIFF_FIELDS,
          )
        : null;
    const accessChanges = await describeAccessChanges(beforeAccess, afterAccess);
    const details = [fieldChanges, accessChanges].filter(Boolean).join('; ') || null;

    await logSecurityEvent('app_updated', res.locals.currentUser!.id, input.name, req.ip ?? null, details);
    res.redirect('/admin/apps?toast=App updated');
  }),
);

adminAppsRouter.post(
  '/:id/delete',
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const app = await getAppById(id);
    await deleteApp(id);
    await logSecurityEvent('app_deleted', res.locals.currentUser!.id, app?.name ?? String(id), req.ip ?? null);
    res.redirect('/admin/apps?toast=App deleted');
  }),
);

/** Access-list diff with user ids resolved to usernames for the security log. */
async function describeAccessChanges(before: number[], after: number[]): Promise<string | null> {
  const usernames = new Map((await listUsers()).map((user) => [user.id, user.username]));
  return summariseAccessChanges(before, after, (userId) => usernames.get(userId) ?? `user #${userId}`);
}

function normaliseUserIds(raw: unknown): number[] {
  if (raw === undefined) return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr.map((v) => Number(v)).filter((n) => Number.isInteger(n));
}
