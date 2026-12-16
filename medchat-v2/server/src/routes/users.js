/**
 * User Routes
 */

const express = require('express');
const router = express.Router();
const UserController = require('../controllers/userController');
const { validate } = require('../middleware/validation');
const { authenticate, authorize } = require('../middleware/auth');
const { uploadMiddleware } = require('../middleware/upload');
const {
  updateUserSchema,
  changePasswordSchema,
  updateProfileSchema,
  updatePreferencesSchema,
  searchUsersSchema,
  confirmJurisdictionSchema,
  deleteMeSchema,
} = require('../validators/user');

// Public routes
/**
 * @swagger
 * /api/users/check-username:
 *   post:
 *     summary: Check if username is available
 *     tags: [Users]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               username:
 *                 type: string
 *     responses:
 *       200:
 *         description: Username availability
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 available:
 *                   type: boolean
 */
router.post('/check-username', UserController.checkUsername);

/**
 * @swagger
 * /api/users/check-email:
 *   post:
 *     summary: Check if email is available
 *     tags: [Users]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *     responses:
 *       200:
 *         description: Email availability
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 available:
 *                   type: boolean
 */
router.post('/check-email', UserController.checkEmail);

/**
 * @swagger
 * /api/users/{id}/avatar:
 *   get:
 *     summary: Stream a public profile avatar from private object storage
 *     tags: [Users]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: JPEG, PNG, or WebP profile image
 *       404:
 *         description: User or avatar not found
 */
// Profile avatars are intentionally public profile media, not medical files.
// The controller streams only the user's avatar object from the private bucket.
router.get('/:id/avatar', UserController.getAvatar);

// All other user routes require authentication.
router.use(authenticate());

/**
 * @swagger
 * /api/users/me:
 *   get:
 *     summary: Get current user profile
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: User profile
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/User'
 */
router.get('/me', UserController.getMe);

// Regional policy snapshot for the authenticated account: jurisdiction,
// data residency, applicable documents and every retention category with its
// mandatory range. Client settings render this; the server stays the source
// of truth (client preferences cannot widen the ranges).
router.get('/me/regional-policy', UserController.getRegionalPolicy);

// First-time confirmation of a legacy account's jurisdiction (NULL column).
// Distinct from PUT /me on purpose: PUT refuses jurisdiction with
// JURISDICTION_IMMUTABLE, this endpoint is the one-shot NULL → confirmed
// transition. See userController.confirmJurisdiction.
router.post(
  '/me/jurisdiction-confirm',
  validate(confirmJurisdictionSchema),
  UserController.confirmJurisdiction
);

/**
 * @swagger
 * /api/users/me:
 *   put:
 *     summary: Update current user profile
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/UpdateUserRequest'
 *     responses:
 *       200:
 *         description: Profile updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/User'
 */
router.put('/me', validate(updateUserSchema), UserController.updateMe);

/**
 * @swagger
 * /api/users/me/password:
 *   put:
 *     summary: Change password
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ChangePasswordRequest'
 *     responses:
 *       200:
 *         description: Password changed successfully
 */
router.put('/me/password', validate(changePasswordSchema), UserController.changePassword);

/**
 * @swagger
 * /api/users/me/profile:
 *   put:
 *     summary: Update user profile (doctor/patient specific)
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/UpdateProfileRequest'
 *     responses:
 *       200:
 *         description: Profile updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/User'
 */
router.put('/me/profile', validate(updateProfileSchema), UserController.updateProfile);

/**
 * @swagger
 * /api/users/me/preferences:
 *   get:
 *     summary: Get user preferences
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: User preferences
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/UserPreferences'
 */
router.get('/me/preferences', UserController.getPreferences);

/**
 * @swagger
 * /api/users/me/preferences:
 *   put:
 *     summary: Update user preferences
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *         content:
 *           application/json:
 *           schema:
 *             $ref: '#/components/schemas/UpdatePreferencesRequest'
 *     responses:
 *       200:
 *         description: Preferences updated successfully
 */
router.put('/me/preferences', validate(updatePreferencesSchema), UserController.updatePreferences);

/**
 * @swagger
 * /api/users/me/avatar:
 *   post:
 *     summary: Upload user avatar
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               avatar:
 *                 type: string
 *                 format: binary
 *     responses:
 *       200:
 *         description: Avatar uploaded successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 avatarUrl:
 *                   type: string
 */
// NOTE: multipart parsing is REQUIRED for the controller to see the file.
// Without the multer middleware every avatar upload returned 400
// "No avatar file provided".
router.post('/me/avatar', uploadMiddleware('avatar'), UserController.uploadAvatar);

/**
 * @swagger
 * /api/users/me/avatar:
 *   delete:
 *     summary: Delete user avatar
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Avatar deleted successfully
 */
router.delete('/me/avatar', UserController.deleteAvatar);

/**
 * @swagger
 * /api/users/me:
 *   delete:
 *     summary: Delete own account (requires confirmation secret)
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [secret]
 *             properties:
 *               secret:
 *                 type: string
 *     responses:
 *       200:
 *         description: Server-side account data deleted; clients wipe local data after this confirmation
 *       401:
 *         description: Invalid confirmation secret
 */
router.delete('/me', validate(deleteMeSchema), UserController.deleteMe);

// Admin routes
// NOTE: the admin role in this system is 'system_admin' (clinic admins get
// their own clinic-scoped access). The old check allowed the non-existent
// 'admin' role and effectively locked system admins out of these endpoints.
router.use(authorize(['system_admin', 'clinic_admin']));

/**
 * @swagger
 * /api/users:
 *   get:
 *     summary: List users (admin only)
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: role
 *         schema:
 *           type: string
 *           enum: [system_admin, clinic_admin, doctor, patient]
 *       - in: query
 *         name: clinicId
 *         schema:
 *           type: string
 *           format: uuid
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [active, inactive, pending, banned, deleted]
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 20
 *     responses:
 *       200:
 *         description: List of users
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/User'
 *                 pagination:
 *                   $ref: '#/components/schemas/Pagination'
 */
router.get('/', validate(searchUsersSchema, 'query'), UserController.list);

// NOTE: `/statistics` MUST be registered before `/:id`, otherwise
// GET /api/users/statistics matches the `/:id` route with
// id === "statistics" and never reaches the statistics controller.
/**
 * @swagger
 * /api/users/statistics:
 *   get:
 *     summary: Get user statistics (admin only)
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: clinicId
 *         schema:
 *           type: string
 *           format: uuid
 *       - in: query
 *         name: role
 *         schema:
 *           type: string
 *           enum: [system_admin, clinic_admin, doctor, patient]
 *     responses:
 *       200:
 *         description: User statistics
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 total:
 *                   type: number
 *                 byRole:
 *                   type: object
 *                 byStatus:
 *                   type: object
 */
router.get('/statistics', UserController.getStatistics);

/**
 * @swagger
 * /api/users/{id}:
 *   get:
 *     summary: Get user by ID (admin only)
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: User details
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/User'
 */
router.get('/:id', UserController.getById);

/**
 * @swagger
 * /api/users/{id}:
 *   put:
 *     summary: Update user (admin only)
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/UpdateUserRequest'
 *     responses:
 *       200:
 *         description: User updated successfully
 */
router.put('/:id', validate(updateUserSchema), UserController.update);

/**
 * @swagger
 * /api/users/{id}:
 *   delete:
 *     summary: Delete user (admin only)
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: User deleted successfully
 */
router.delete('/:id', UserController.delete);

/**
 * @swagger
 * /api/users/{id}/status:
 *   put:
 *     summary: Update user status (admin only)
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               status:
 *                 type: string
 *                 enum: [active, inactive, pending, banned, deleted]
 *               reason:
 *                 type: string
 *     responses:
 *       200:
 *         description: Status updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/User'
 */
router.put('/:id/status', UserController.updateStatus);

/**
 * @swagger
 * /api/users/{id}/role:
 *   put:
 *     summary: Update user role (admin only)
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               role:
 *                 type: string
 *                 enum: [system_admin, clinic_admin, doctor, patient]
 *     responses:
 *       200:
 *         description: Role updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/User'
 */
router.put('/:id/role', authorize(['system_admin']), UserController.updateRole);

module.exports = router;
