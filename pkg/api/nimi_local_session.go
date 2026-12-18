package api

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"net/http"
	"sync"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/mayswind/ezbookkeeping/pkg/core"
	"github.com/mayswind/ezbookkeeping/pkg/errs"
	"github.com/mayswind/ezbookkeeping/pkg/log"
	"github.com/mayswind/ezbookkeeping/pkg/models"
	"github.com/mayswind/ezbookkeeping/pkg/services"
)

const (
	nimiLocalUsername        = "personal"
	nimiLocalEmail           = "personal@local.ezbookkeeping"
	nimiLocalNickname        = "Personal Ledger"
	nimiLocalDefaultCurrency = "USD"
	nimiHostKeyHeader        = "X-Nimi-Host-Key"
)

var nimiLocalProvisionMu sync.Mutex

// NimiHostKeyMiddleware enforces that every HTTP request to the embedded Nimi companion
// carries the per-launch 256-bit host key injected by the Electron main process.
func NimiHostKeyMiddleware(expectedKey string) gin.HandlerFunc {
	expectedBytes := []byte(expectedKey)

	return func(c *gin.Context) {
		provided := c.GetHeader(nimiHostKeyHeader)
		if len(provided) == 0 || subtle.ConstantTimeCompare([]byte(provided), expectedBytes) != 1 {
			c.AbortWithStatusJSON(http.StatusForbidden, gin.H{
				"success":      false,
				"errorCode":    errs.ErrUnauthorizedAccess.Code(),
				"errorMessage": "Forbidden",
			})
			return
		}
		c.Next()
	}
}

// LocalSessionHandler idempotently provisions a clean single-user personal ledger
// inside the Nimi-assigned SQLite profile and issues a standard ezBookkeeping session token.
func (a *AuthorizationsApi) LocalSessionHandler(c *core.WebContext) (any, *errs.Error) {
	nimiLocalProvisionMu.Lock()
	defer nimiLocalProvisionMu.Unlock()

	user, err := a.users.GetUserByUsername(c, nimiLocalUsername)
	if err != nil {
		if err != errs.ErrUserNotFound {
			log.Errorf(c, "[nimi.LocalSessionHandler] failed to look up local user: %s", err.Error())
			return nil, errs.Or(err, errs.ErrOperationFailed)
		}

		user, err = a.provisionLocalLedgerUser(c)
		if err != nil {
			log.Errorf(c, "[nimi.LocalSessionHandler] failed to provision local user: %s", err.Error())
			return nil, errs.Or(err, errs.ErrOperationFailed)
		}
	}

	if user.Disabled {
		return nil, errs.ErrUserIsDisabled
	}

	_ = a.ensureStarterAccountsAndCategories(c, user)
	_ = a.users.UpdateUserLastLoginTime(c, user.Uid)

	token, claims, tokenRecord, err := a.tokens.CreateToken(c, user)
	if err != nil {
		log.Errorf(c, "[nimi.LocalSessionHandler] failed to issue token: %s", err.Error())
		return nil, errs.ErrTokenGenerating
	}

	c.SetTextualToken(token)
	c.SetTokenClaims(claims)
	c.SetTokenRecord(tokenRecord)

	userApplicationCloudSettings, err := a.userAppCloudSettings.GetUserApplicationCloudSettingsByUid(c, user.Uid)
	var applicationCloudSettingSlice *models.ApplicationCloudSettingSlice
	if err == nil && userApplicationCloudSettings != nil && len(userApplicationCloudSettings.Settings) > 0 {
		applicationCloudSettingSlice = &userApplicationCloudSettings.Settings
	}

	authResp, err := a.getAuthResponse(c, token, claims, tokenRecord, false, user, applicationCloudSettingSlice)
	if err != nil {
		log.Errorf(c, "[nimi.LocalSessionHandler] failed to build auth response: %s", err.Error())
		return nil, errs.Or(err, errs.ErrOperationFailed)
	}

	return authResp, nil
}

func (a *AuthorizationsApi) provisionLocalLedgerUser(c *core.WebContext) (*models.User, error) {
	passwordBytes := make([]byte, 24)
	if _, err := rand.Read(passwordBytes); err != nil {
		return nil, err
	}

	user := &models.User{
		Username:             nimiLocalUsername,
		Email:                nimiLocalEmail,
		Nickname:             nimiLocalNickname,
		Password:             hex.EncodeToString(passwordBytes),
		Language:             "",
		DefaultCurrency:      nimiLocalDefaultCurrency,
		FirstDayOfWeek:       core.WEEKDAY_MONDAY,
		ExpenseAmountColor:   models.AMOUNT_COLOR_TYPE_DEFAULT,
		IncomeAmountColor:    models.AMOUNT_COLOR_TYPE_DEFAULT,
		FiscalYearStart:      core.FISCAL_YEAR_START_DEFAULT,
		TransactionEditScope: models.TRANSACTION_EDIT_SCOPE_ALL,
		FeatureRestriction:   a.CurrentConfig().DefaultFeatureRestrictions,
	}

	if err := a.users.CreateUser(c, user, false); err != nil {
		return nil, err
	}

	return user, nil
}

func (a *AuthorizationsApi) ensureStarterAccountsAndCategories(c *core.WebContext, user *models.User) error {
	accountCount, err := services.Accounts.GetTotalAccountCountByUid(c, user.Uid)
	if err == nil && accountCount == 0 {
		starterWallet := &models.Account{
			Uid:             user.Uid,
			Category:        models.ACCOUNT_CATEGORY_CASH,
			Type:            models.ACCOUNT_TYPE_SINGLE_ACCOUNT,
			ParentAccountId: models.LevelOneAccountParentId,
			Name:            "Personal Wallet",
			DisplayOrder:    1,
			Icon:            1,
			Color:           "c67e48",
			Currency:        user.DefaultCurrency,
			Balance:         0,
			Comment:         "Default local personal wallet",
		}
		if createErr := services.Accounts.CreateAccounts(c, starterWallet, 0, nil, nil, time.UTC); createErr != nil {
			log.Warnf(c, "[nimi.ensureStarterAccountsAndCategories] failed to create starter account: %s", createErr.Error())
		}
	}

	categories, err := services.TransactionCategories.GetAllCategoriesByUid(c, user.Uid, 0, -1)
	if err == nil && len(categories) == 0 {
		presetReq := buildDefaultPresetCategoriesRequest()
		if _, createErr := TransactionCategories.createBatchCategories(c, user.Uid, presetReq); createErr != nil {
			log.Warnf(c, "[nimi.ensureStarterAccountsAndCategories] failed to seed preset categories: %s", createErr.Error())
		}
	}

	return nil
}

func buildDefaultPresetCategoriesRequest() *models.TransactionCategoryCreateBatchRequest {
	expense := func(name string, icon int64, color string, subs ...string) *models.TransactionCategoryCreateWithSubCategories {
		subReqs := make([]*models.TransactionCategoryCreateRequest, 0, len(subs))
		for _, sub := range subs {
			subReqs = append(subReqs, &models.TransactionCategoryCreateRequest{
				Name:  sub,
				Type:  models.CATEGORY_TYPE_EXPENSE,
				Icon:  icon,
				Color: color,
			})
		}
		return &models.TransactionCategoryCreateWithSubCategories{
			Name:          name,
			Type:          models.CATEGORY_TYPE_EXPENSE,
			Icon:          icon,
			Color:         color,
			SubCategories: subReqs,
		}
	}

	income := func(name string, icon int64, color string, subs ...string) *models.TransactionCategoryCreateWithSubCategories {
		subReqs := make([]*models.TransactionCategoryCreateRequest, 0, len(subs))
		for _, sub := range subs {
			subReqs = append(subReqs, &models.TransactionCategoryCreateRequest{
				Name:  sub,
				Type:  models.CATEGORY_TYPE_INCOME,
				Icon:  icon,
				Color: color,
			})
		}
		return &models.TransactionCategoryCreateWithSubCategories{
			Name:          name,
			Type:          models.CATEGORY_TYPE_INCOME,
			Icon:          icon,
			Color:         color,
			SubCategories: subReqs,
		}
	}

	transfer := func(name string, icon int64, color string, subs ...string) *models.TransactionCategoryCreateWithSubCategories {
		subReqs := make([]*models.TransactionCategoryCreateRequest, 0, len(subs))
		for _, sub := range subs {
			subReqs = append(subReqs, &models.TransactionCategoryCreateRequest{
				Name:  sub,
				Type:  models.CATEGORY_TYPE_TRANSFER,
				Icon:  icon,
				Color: color,
			})
		}
		return &models.TransactionCategoryCreateWithSubCategories{
			Name:          name,
			Type:          models.CATEGORY_TYPE_TRANSFER,
			Icon:          icon,
			Color:         color,
			SubCategories: subReqs,
		}
	}

	return &models.TransactionCategoryCreateBatchRequest{
		Categories: []*models.TransactionCategoryCreateWithSubCategories{
			expense("Food & Drink", 1, "ff6b22", "Groceries", "Dining", "Coffee & Snacks"),
			expense("Transportation", 300, "2196f3", "Public Transit", "Fuel", "Ride Share"),
			expense("Shopping", 100, "673ab7", "Household", "Clothing", "Electronics"),
			expense("Housing & Utilities", 200, "ff9500", "Rent & Mortgage", "Electricity & Water", "Internet"),
			expense("Health & Wellness", 600, "009688", "Medical", "Pharmacy", "Fitness"),
			expense("Entertainment", 500, "3f51b5", "Subscriptions", "Movies & Events", "Travel"),
			income("Occupational Income", 2000, "4cd964", "Salary", "Bonus", "Freelance"),
			income("Other Income", 1000, "8e8e93", "Investment Return", "Reimbursement", "Gift"),
			transfer("General Transfer", 4000, "ff6b22", "Account Transfer", "Card Repayment"),
		},
	}
}
